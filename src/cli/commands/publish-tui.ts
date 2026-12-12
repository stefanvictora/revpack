import type {
  GenerationAttribution,
  NewFinding,
  OutputState,
  ProviderType,
  PublishSelection,
  ReplyDraft,
  ReviewThread,
} from '../../core/types.js';
import chalk from 'chalk';
import stringWidth from 'string-width';
import { editDraftBody } from './publish-tui-editor.js';
import { emitKeypressEvents } from 'node:readline';
import {
  sanitizeTerminalText,
  fitColumn,
  truncateColumn,
  visibleText,
  wrapText,
  wrapTextPreservingWhitespace,
} from '../terminal-text.js';
import { formatDiffPositionLabel } from '../../workspace/diff-context.js';
import { renderMarkdownPreview, renderMarkdownPreviewLabel, renderMarkdownTitleLabel } from './publish-tui-markdown.js';
import {
  formatPublishAttributionLabel,
  generationPublishAttribution,
  missingGenerationModel,
} from '../../orchestration/comment-attribution.js';

export type PublishTerminalKey =
  | 'up'
  | 'down'
  | 'space'
  | 'toggle-group'
  | 'toggle-resolve'
  | 'page-up'
  | 'page-down'
  | 'enter'
  | 'escape'
  | 'interrupt'
  | 'resize'
  | 'edit'
  | 'save'
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'backspace'
  | 'delete'
  | 'other';

export interface PublishTerminalMouseWheel {
  kind: 'mouse-wheel';
  direction: 'up' | 'down';
  x: number;
  y: number;
}

export type PublishTerminalInput = PublishTerminalKey | PublishTerminalMouseWheel | { kind: 'text'; text: string };

export interface PublishTerminal {
  readonly interactive: boolean;
  dimensions(): { columns: number; rows: number };
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  readKey(): Promise<PublishTerminalInput>;
  writeFrame(frame: string): void;
}

interface KeypressDetails {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  sequence?: string;
}

function decodeNodeKey(value: string | undefined, key: KeypressDetails | undefined): PublishTerminalInput {
  if (key?.ctrl && key.name === 'c') return 'interrupt';
  if (key?.ctrl && key.name === 's') return 'save';
  if (key?.name === 'escape') return 'escape';
  if (key?.ctrl || key?.meta) return 'other';
  switch (key?.name) {
    case 'left':
    case 'right':
    case 'home':
    case 'end':
    case 'backspace':
    case 'delete':
      return key.name;
    case 'tab':
      return { kind: 'text', text: '\t' };
    case 'up':
      return 'up';
    case 'down':
      return 'down';
    case 'pageup':
      return 'page-up';
    case 'pagedown':
      return 'page-down';
    case 'return':
    case 'enter':
      return 'enter';
    case 'space':
      return 'space';
  }
  if (value === ' ') return 'space';
  if (value === 'a') return 'toggle-group';
  if (value === 'r') return 'toggle-resolve';
  if (value === 'e') return 'edit';
  return value && !/\p{Cc}/u.test(value) ? { kind: 'text', text: value } : 'other';
}

class NodePublishTerminal implements PublishTerminal {
  readonly interactive: boolean;
  private started = false;
  private wasRaw = false;
  private shouldPauseOnStop = false;
  private alternateScreen = false;
  private mouseTracking = false;
  private mouseReport: string | undefined;
  private pastedText: string | undefined;
  private readonly queue: PublishTerminalInput[] = [];
  private pendingRead?: (input: PublishTerminalInput) => void;

  private enqueue(input: PublishTerminalInput): void {
    if (this.pendingRead) {
      const resolve = this.pendingRead;
      this.pendingRead = undefined;
      resolve(input);
    } else {
      this.queue.push(input);
    }
  }

  private readonly onResize = (): void => this.enqueue('resize');

  private readonly onKeypress = (value: string | undefined, key?: KeypressDetails): void => {
    if (this.pastedText !== undefined) {
      if (key?.name === 'paste-end') {
        this.enqueue({ kind: 'text', text: this.pastedText.replace(/\r\n?/g, '\n') });
        this.pastedText = undefined;
      } else {
        this.pastedText += key?.sequence ?? value ?? '';
      }
      return;
    }
    if (key?.name === 'paste-start') {
      this.pastedText = '';
      return;
    }
    // Readline emits the SGR prefix as one key followed by individual digits and separators.
    if (key?.sequence === '\u001b[<') {
      this.mouseReport = '';
      return;
    }
    if (this.mouseReport !== undefined) {
      if (value && /^[\d;]$/.test(value) && this.mouseReport.length < 40) {
        this.mouseReport += value;
        return;
      }
      const fields = /^(\d+);(\d+);(\d+)$/.exec(this.mouseReport);
      this.mouseReport = undefined;
      if (fields && (value === 'M' || value === 'm')) {
        const button = Number(fields[1]) & ~(4 | 8 | 16);
        this.enqueue(
          button === 64 || button === 65
            ? {
                kind: 'mouse-wheel',
                direction: button === 64 ? 'up' : 'down',
                x: Number(fields[2]),
                y: Number(fields[3]),
              }
            : 'other',
        );
        return;
      }
    }
    this.enqueue(decodeNodeKey(value, key));
  };

  private detachInput(): void {
    this.input.off('keypress', this.onKeypress);
    this.output.off('resize', this.onResize);
    this.queue.length = 0;
    this.mouseReport = undefined;
    this.pastedText = undefined;
    this.pendingRead = undefined;
  }

  constructor(
    private readonly input: NodeJS.ReadStream,
    private readonly output: NodeJS.WriteStream,
  ) {
    this.interactive = input.isTTY && output.isTTY;
  }

  dimensions(): { columns: number; rows: number } {
    return {
      columns: Math.max(20, this.output.columns || 80),
      rows: Math.max(8, this.output.rows || 24),
    };
  }

  start(): void {
    if (this.started) return;
    this.wasRaw = this.input.isRaw;
    this.shouldPauseOnStop = this.input.readableFlowing !== true;
    this.started = true;
    try {
      emitKeypressEvents(this.input);
      this.input.on('keypress', this.onKeypress);
      this.output.on('resize', this.onResize);
      this.input.setRawMode?.(true);
      this.input.resume();
      this.alternateScreen = true;
      this.output.write('\u001b[?1049h');
      this.output.write('\u001b[?25l');
      this.output.write('\u001b[?1000h\u001b[?1006h');
      this.mouseTracking = true;
      this.output.write('\u001b[?2004h');
    } catch (error) {
      this.started = false;
      this.detachInput();
      try {
        this.input.setRawMode?.(this.wasRaw);
      } catch {
        // Preserve the startup error while making every cleanup step best-effort.
      }
      try {
        if (this.shouldPauseOnStop) this.input.pause();
      } catch {
        // Preserve the startup error while making every cleanup step best-effort.
      }
      try {
        if (this.mouseTracking) {
          this.output.write('\u001b[?2004l');
          this.output.write('\u001b[?1006l\u001b[?1000l');
          this.mouseTracking = false;
        }
      } catch {
        // Preserve the startup error even when restoring mouse tracking also fails.
      }
      try {
        this.output.write('\u001b[?25h');
      } catch {
        // Preserve the startup error even when the output stream is also failing.
      }
      if (this.alternateScreen) {
        try {
          this.output.write('\u001b[?1049l');
        } catch {
          // Preserve the startup error even when restoring the screen also fails.
        } finally {
          this.alternateScreen = false;
        }
      }
      throw error;
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    try {
      this.detachInput();
      this.input.setRawMode?.(this.wasRaw);
    } finally {
      try {
        if (this.shouldPauseOnStop) this.input.pause();
      } finally {
        try {
          if (this.mouseTracking) {
            this.output.write('\u001b[?2004l');
            this.output.write('\u001b[?1006l\u001b[?1000l');
            this.mouseTracking = false;
          }
        } finally {
          try {
            this.output.write('\u001b[?25h');
          } finally {
            try {
              this.output.write('\u001b[?1049l');
            } finally {
              this.alternateScreen = false;
            }
          }
        }
      }
    }
  }

  readKey(): Promise<PublishTerminalInput> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => {
      this.pendingRead = resolve;
    });
  }

  writeFrame(frame: string): void {
    this.output.write(`\u001b[2J\u001b[H${frame}`);
  }
}

export function createNodePublishTerminal(
  streams: { input?: NodeJS.ReadStream; output?: NodeJS.WriteStream } = {},
): PublishTerminal {
  return new NodePublishTerminal(streams.input ?? process.stdin, streams.output ?? process.stdout);
}

export interface GuidedPublishModel {
  saveBody(kind: 'finding' | 'reply', index: number, body: string): Promise<void>;
  provider: ProviderType;
  findings: ReadonlyArray<{ index: number; value: NewFinding }>;
  findingContexts: ReadonlyMap<number, string>;
  replies: ReadonlyArray<{ index: number; value: ReplyDraft; resolved?: boolean; missing?: boolean }>;
  replyContexts: ReadonlyMap<number, ReviewThread>;
  summary: { state: OutputState; content: string };
  note: { content: string };
  checkpoint: {
    state: 'none' | 'current' | 'outdated' | 'unknown';
    targetHeadSha: string;
  };
}

const NON_INTERACTIVE_MESSAGE =
  'Interactive publishing requires a terminal.\n' +
  'Use `revpack publish all` or a specific `revpack publish <command>` in scripts.';

function requireInteractive(terminal: PublishTerminal): void {
  if (!terminal.interactive) throw new Error(NON_INTERACTIVE_MESSAGE);
}

const THREAD_ID_COLLATOR = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function sanitizeGuidedPublishModel(model: GuidedPublishModel): GuidedPublishModel {
  return {
    ...model,
    findings: model.findings.map(({ index, value }) => ({
      index,
      value: {
        ...value,
        oldPath: sanitizeTerminalText(value.oldPath),
        newPath: sanitizeTerminalText(value.newPath),
        body: sanitizeTerminalText(value.body),
        category: sanitizeTerminalText(value.category),
        generation: value.generation ? { model: sanitizeTerminalText(value.generation.model) } : undefined,
      },
    })),
    findingContexts: new Map(
      [...model.findingContexts].map(([index, context]) => [index, sanitizeTerminalText(context)]),
    ),
    replies: model.replies
      .map(({ index, value, resolved = model.replyContexts.get(index)?.resolved, missing }) => ({
        index,
        resolved,
        missing,
        value: {
          ...value,
          resolve: !resolved && !missing && value.resolve,
          threadId: sanitizeTerminalText(value.threadId),
          body: sanitizeTerminalText(value.body),
          generation: value.generation ? { model: sanitizeTerminalText(value.generation.model) } : undefined,
        },
      }))
      .sort((left, right) => THREAD_ID_COLLATOR.compare(left.value.threadId, right.value.threadId)),
    replyContexts: new Map(
      [...model.replyContexts].map(([index, context]) => [
        index,
        {
          ...context,
          threadId: sanitizeTerminalText(context.threadId),
          position: context.position
            ? {
                ...context.position,
                filePath: sanitizeTerminalText(context.position.filePath),
                oldPath:
                  context.position.oldPath === undefined ? undefined : sanitizeTerminalText(context.position.oldPath),
                newPath:
                  context.position.newPath === undefined ? undefined : sanitizeTerminalText(context.position.newPath),
              }
            : undefined,
          comments: context.comments.map((comment) => ({
            ...comment,
            author: sanitizeTerminalText(comment.author),
            body: sanitizeTerminalText(comment.body),
          })),
        },
      ]),
    ),
    summary: { ...model.summary, content: sanitizeTerminalText(model.summary.content) },
    note: { content: sanitizeTerminalText(model.note.content) },
    checkpoint: {
      ...model.checkpoint,
      targetHeadSha: sanitizeTerminalText(model.checkpoint.targetHeadSha),
    },
  };
}

interface SelectionState {
  findingIndexes: Set<number>;
  replyIndexes: Set<number>;
  summary: boolean;
  note: boolean;
  checkpoint: boolean;
  checkpointExplicit: boolean;
}

type FocusTarget =
  | { kind: 'finding'; group: 'findings'; index: number }
  | { kind: 'reply'; group: 'replies'; index: number }
  | { kind: 'summary'; group: 'documents' }
  | { kind: 'note'; group: 'documents' }
  | { kind: 'checkpoint'; group: 'review-state' };

function initialSelection(model: GuidedPublishModel): SelectionState {
  return {
    findingIndexes: new Set(model.findings.map((finding) => finding.index)),
    replyIndexes: new Set(model.replies.filter((reply) => !reply.missing).map((reply) => reply.index)),
    summary: model.summary.state === 'pending' || model.summary.state === 'modified since publish',
    note: model.note.content.trim().length > 0,
    checkpoint: model.checkpoint.state !== 'current' && !model.replies.some((reply) => reply.missing),
    checkpointExplicit: false,
  };
}

function toPublishSelection(model: GuidedPublishModel, selection: SelectionState): PublishSelection {
  const replies = model.replies.filter((reply) => selection.replyIndexes.has(reply.index));
  return {
    findingIndexes: model.findings
      .filter((finding) => selection.findingIndexes.has(finding.index))
      .map((finding) => finding.index),
    replyIndexes: replies.map((reply) => reply.index),
    resolveReplyIndexes: replies.filter((reply) => reply.value.resolve).map((reply) => reply.index),
    summary: selection.summary,
    note: selection.note,
    checkpoint: selection.checkpoint,
  };
}

function focusTargets(model: GuidedPublishModel): FocusTarget[] {
  const targets: FocusTarget[] = [];
  if (model.findings.length > 0) {
    targets.push(
      ...model.findings.map(({ index }) => ({ kind: 'finding' as const, group: 'findings' as const, index })),
    );
  }
  if (model.replies.length > 0) {
    targets.push(...model.replies.map(({ index }) => ({ kind: 'reply' as const, group: 'replies' as const, index })));
  }
  if (model.summary.state === 'pending' || model.summary.state === 'modified since publish') {
    targets.push({ kind: 'summary', group: 'documents' });
  }
  if (model.note.content.trim()) targets.push({ kind: 'note', group: 'documents' });
  if (model.checkpoint.state !== 'current') targets.push({ kind: 'checkpoint', group: 'review-state' });
  return targets;
}

function deferredDraftCount(model: GuidedPublishModel, selection: SelectionState): number {
  return model.findings.length - selection.findingIndexes.size + model.replies.length - selection.replyIndexes.size;
}

function unpublishedDocuments(model: GuidedPublishModel, selection: SelectionState): string[] {
  const documents: string[] = [];
  const summaryPending = model.summary.state === 'pending' || model.summary.state === 'modified since publish';
  if (summaryPending && !selection.summary) documents.push('Summary');
  if (model.note.content.trim() && !selection.note) documents.push('Review note');
  return documents;
}

function joinWithAnd(values: readonly string[]): string {
  if (values.length < 2) return values[0] ?? '';
  return `${values.slice(0, -1).join(', ')} and ${values.at(-1)}`;
}

function checkpointWarning(model: GuidedPublishModel, selection: SelectionState): string | null {
  const drafts = deferredDraftCount(model, selection);
  const documents = unpublishedDocuments(model, selection);
  if (!selection.checkpoint || !selection.checkpointExplicit || (drafts === 0 && documents.length === 0)) return null;
  if (documents.length === 0) {
    return `Warning: the checkpoint will be recorded while ${drafts} ${
      drafts === 1 ? 'draft remains' : 'drafts remain'
    } unpublished.`;
  }
  const remaining = [...(drafts > 0 ? [`${drafts} ${drafts === 1 ? 'draft' : 'drafts'}`] : []), ...documents];
  return `Warning: the checkpoint will be recorded while ${joinWithAnd(remaining)} ${
    drafts + documents.length === 1 ? 'remains' : 'remain'
  } unpublished.`;
}

function focusedLineIndex(lines: readonly string[]): number {
  return lines.findIndex((line) => /^\s*> /.test(visibleText(line)) || /^\s{2}> /.test(visibleText(line)));
}

function visibleListLines(lines: readonly string[], height: number): string[] {
  if (lines.length === 0 || height <= 0) return [];
  if (lines.length <= height) return [...lines];
  const header = lines[0];
  const body = lines.slice(1);
  const bodyHeight = Math.max(1, height - 1);
  const focused = Math.max(0, focusedLineIndex(lines) - 1);
  const start = Math.min(Math.max(0, focused - bodyHeight + 1), Math.max(0, body.length - bodyHeight));
  return [header, ...body.slice(start, start + bodyHeight)];
}

function severityHeading(severity: NewFinding['severity'], category: string, width: number): string[] {
  const heading = wrapText(`${severity.toUpperCase()} · ${category}`, width);
  switch (severity) {
    case 'blocker':
    case 'high':
      return heading.map((line) => chalk.red.bold(line));
    case 'medium':
      return heading.map((line) => chalk.yellow.bold(line));
    case 'low':
      return heading.map((line) => chalk.blue.bold(line));
    case 'nit':
      return heading.map((line) => chalk.gray.bold(line));
  }
}

function boldWrapped(text: string, width: number): string[] {
  return wrapText(text, width).map((line) => chalk.bold(line));
}

function dimWrapped(text: string, width: number): string[] {
  return wrapText(text, width).map((line) => chalk.dim(line));
}

function warningWrapped(text: string, width: number): string[] {
  return wrapText(text, width).map((line) => chalk.yellow(line));
}

function generationAttributionLines(
  generation: GenerationAttribution | undefined,
  width: number,
  warnWhenMissing = true,
): string[] {
  const attribution = generationPublishAttribution(generation);
  return [
    '',
    ...dimWrapped(`🤖 ${formatPublishAttributionLabel(attribution)}`, width),
    ...(warnWhenMissing && missingGenerationModel(attribution)
      ? warningWrapped(
          'Warning: model metadata is missing or invalid; generic AI attribution will be published.',
          width,
        )
      : []),
  ];
}

function wrapCodeContext(context: string, width: number): string[] {
  return context.split('\n').flatMap((line) => {
    const separator = ' │ ';
    const contentStart = line.indexOf(separator, 3) + separator.length;
    if (contentStart < separator.length) return wrapText(line, width);

    const prefix = line.slice(0, contentStart);
    const prefixWidth = visibleText(prefix).length;
    if (prefixWidth >= width) return wrapText(line, width);

    const content = line.slice(contentStart);
    const contentWidth = width - prefixWidth;
    const leadingSpaces = /^ */u.exec(content)?.[0] ?? '';
    const continuationIndent = leadingSpaces.slice(0, Math.max(0, contentWidth - 1));
    const contentLines = wrapTextPreservingWhitespace(content, contentWidth, contentWidth - continuationIndent.length);
    const spanMarker = /^([-+ ] )([┌│└]) /u.exec(prefix)?.[2];
    const replaceSpanMarker = (value: string, marker: string): string =>
      `${value.slice(0, 2)}${marker}${value.slice(3)}`;
    const firstPrefix = spanMarker === '└' && contentLines.length > 1 ? replaceSpanMarker(prefix, '│') : prefix;

    return contentLines.map((contentLine, index) => {
      if (index === 0) return `${firstPrefix}${contentLine}`;

      const continuationMarker =
        spanMarker === undefined ? undefined : spanMarker === '└' && index === contentLines.length - 1 ? '└' : '│';
      const blankGutter = ' '.repeat(Math.max(0, prefixWidth - 2));
      const continuationGutter = continuationMarker ? replaceSpanMarker(blankGutter, continuationMarker) : blankGutter;
      return `${continuationGutter}│ ${continuationIndent}${contentLine}`;
    });
  });
}

const REPLY_CONTEXT_MAX_CHARACTERS = 500;
const REPLY_CONTEXT_MAX_LINES = 6;

function compactReplyContext(text: string, width: number): string[] {
  let excerpt = text.trim();
  if (excerpt.length > REPLY_CONTEXT_MAX_CHARACTERS) {
    const candidate = excerpt.slice(0, REPLY_CONTEXT_MAX_CHARACTERS - 1).trimEnd();
    const lastWhitespace = Math.max(candidate.lastIndexOf(' '), candidate.lastIndexOf('\n'));
    excerpt = `${
      lastWhitespace >= Math.floor(REPLY_CONTEXT_MAX_CHARACTERS * 0.75)
        ? candidate.slice(0, lastWhitespace).trimEnd()
        : candidate
    }…`;
  }

  const lines = renderMarkdownPreview(excerpt || '(empty comment)', Math.max(10, width - 2));
  const visibleLines =
    lines.length <= REPLY_CONTEXT_MAX_LINES ? lines : [...lines.slice(0, REPLY_CONTEXT_MAX_LINES - 1), '…'];
  return visibleLines.map((line) => (line ? `> ${line}` : '>'));
}

function authorMention(author: string): string {
  return author.startsWith('@') ? author : `@${author}`;
}

type DraftFocus = Extract<FocusTarget, { kind: 'finding' | 'reply' }>;

function renderDraftContext(model: GuidedPublishModel, focus: DraftFocus, width: number): string[] {
  if (focus.kind === 'finding') {
    const finding = model.findings.find(({ index }) => index === focus.index)?.value;
    if (!finding) return [];
    const context = model.findingContexts.get(focus.index);
    const positionLabel = formatDiffPositionLabel(finding) ?? 'position unavailable';
    const path = finding.oldPath === finding.newPath ? finding.newPath : `${finding.oldPath} → ${finding.newPath}`;
    return [
      ...severityHeading(finding.severity, finding.category, width),
      ...dimWrapped(`${path} · ${positionLabel}`, width),
      ...(context ? ['', ...wrapCodeContext(context, width)] : []),
    ];
  }
  const entry = model.replies.find(({ index }) => index === focus.index);
  if (!entry) return [];
  const reply = entry.value;
  const context = model.replyContexts.get(focus.index);
  const replyPositionLabel = context?.position ? formatDiffPositionLabel(context.position) : null;
  const contextPosition = context?.position
    ? `${context.position.filePath}${replyPositionLabel ? ` · ${replyPositionLabel}` : ''}`
    : null;
  const originalComment = context?.comments[0];
  return [
    ...boldWrapped(
      `Reply ${reply.threadId} · ${entry.resolved ? 'already resolved · reply only' : reply.resolve ? 'resolves thread' : 'reply only'}`,
      width,
    ),
    ...(entry.missing ? warningWrapped('Thread missing from bundle. This reply will stay in drafts.', width) : []),
    ...(contextPosition ? dimWrapped(contextPosition, width) : []),
    '',
    ...(originalComment
      ? [
          ...dimWrapped(`In reply to ${authorMention(originalComment.author)}:`, width),
          '',
          ...compactReplyContext(originalComment.body, width),
        ]
      : dimWrapped(`Thread context unavailable for ${reply.threadId}.`, width)),
  ];
}

function focusedDraft(model: GuidedPublishModel, focus: DraftFocus): NewFinding | ReplyDraft {
  const drafts = focus.kind === 'finding' ? model.findings : model.replies;
  return drafts.find(({ index }) => index === focus.index)!.value;
}

function renderPreview(
  model: GuidedPublishModel,
  selection: SelectionState,
  focus: FocusTarget | undefined,
  width: number,
): string[] {
  if (focus?.kind === 'finding' || focus?.kind === 'reply') {
    const draft = focusedDraft(model, focus);
    return [
      ...renderDraftContext(model, focus, width),
      '',
      ...renderMarkdownPreview(draft.body, width),
      ...generationAttributionLines(draft.generation, width),
    ];
  }
  if (focus?.kind === 'summary') {
    return [
      ...boldWrapped('Summary', width),
      ...dimWrapped('Updates the managed PR/MR description section.', width),
      '',
      ...renderMarkdownPreview(model.summary.content, width),
    ];
  }
  if (focus?.kind === 'note') {
    const delivery =
      model.provider === 'github' && selection.findingIndexes.size > 0
        ? 'Included in the GitHub review with selected findings.'
        : 'Creates a target-level review note.';
    return [
      ...boldWrapped('Review note', width),
      ...dimWrapped(delivery, width),
      '',
      ...renderMarkdownPreview(model.note.content, width),
      ...generationAttributionLines(undefined, width, false),
    ];
  }
  if (focus?.kind === 'checkpoint') {
    const drafts = deferredDraftCount(model, selection);
    const documents = unpublishedDocuments(model, selection);
    const state =
      model.checkpoint.state === 'none'
        ? 'not recorded'
        : model.checkpoint.state === 'outdated'
          ? 'needs update'
          : model.checkpoint.state;
    return [
      ...boldWrapped('Checkpoint', width),
      ...wrapText(
        `Target head: ${model.checkpoint.targetHeadSha ? model.checkpoint.targetHeadSha.slice(0, 8) : '<unknown>'}`,
        width,
      ),
      ...wrapText(`Current state: ${state}`, width),
      ...wrapText(`Drafts remaining: ${drafts}`, width),
      ...(documents.length > 0 ? wrapText(`Unpublished documents: ${joinWithAnd(documents)}`, width) : []),
    ];
  }
  return [];
}

interface SelectionLayout {
  materialLines: string[];
  footerLines: string[];
  wide: boolean;
  listWidth: number;
  previewWidth: number;
  availableHeight: number;
  listHeight: number;
  previewHeight: number;
}

function selectionKeyHelp(model: GuidedPublishModel, focus: FocusTarget | undefined, columns: number): string[] {
  const reply = focus?.kind === 'reply' ? model.replies.find(({ index }) => index === focus.index) : undefined;
  const actions = [];
  if (focus && !reply?.missing) actions.push('Space toggle');
  const canToggleSection = !reply?.missing || model.replies.some((item) => !item.missing);
  if (focus && focus.kind !== 'checkpoint' && canToggleSection) actions.push('a toggle section');
  if (focus?.kind === 'finding' || reply) actions.push('e edit');
  if (reply && !reply.resolved && !reply.missing) actions.push('r toggle resolution');

  const navigation = ['↑↓/wheel navigate', 'PgUp/PgDn scroll', 'Enter next', 'Esc cancel'];
  // Keep the footer height stable as focus moves between drafts and documents.
  const groups = columns >= 120 ? [[...actions, ...navigation]] : [actions, navigation];
  return groups.flatMap((group) => {
    const lines: string[] = [];
    for (const hint of group) {
      const last = lines.at(-1);
      const combined = last ? `${last}  ${hint}` : hint;
      if (last && stringWidth(combined) <= columns) lines[lines.length - 1] = combined;
      else lines.push(hint);
    }
    return lines.map((line) => chalk.dim(line));
  });
}

function selectionFooterLines(
  model: GuidedPublishModel,
  selection: SelectionState,
  focus: FocusTarget | undefined,
  columns: number,
): string[] {
  const selectedCount =
    selection.findingIndexes.size +
    selection.replyIndexes.size +
    Number(selection.summary) +
    Number(selection.note) +
    Number(selection.checkpoint);
  const deferredDrafts = deferredDraftCount(model, selection);
  const warning = checkpointWarning(model, selection);
  return [
    '',
    ...wrapText(
      `${selectedCount} items selected • ${deferredDrafts} ${deferredDrafts === 1 ? 'draft' : 'drafts'} will remain`,
      columns,
    ),
    ...(warning ? warningWrapped(warning, columns) : []),
    ...selectionKeyHelp(model, focus, columns),
  ];
}

function selectionLayout(
  model: GuidedPublishModel,
  selection: SelectionState,
  focus: FocusTarget | undefined,
  dimensions: { columns: number; rows: number },
): SelectionLayout {
  const wide = dimensions.columns >= 100;
  const listWidth = wide ? Math.min(48, Math.max(34, Math.floor(dimensions.columns * 0.38))) : dimensions.columns;
  const materialLines = selectionMaterialLines(model, selection, focus, listWidth);
  const footerLines = selectionFooterLines(model, selection, focus, dimensions.columns);
  const previewWidth = wide ? Math.max(20, dimensions.columns - listWidth - 3) : Math.max(20, dimensions.columns - 2);
  const availableHeight = Math.max(6, dimensions.rows - footerLines.length);
  const previewChromeHeight = (wide ? 0 : 1) + Number(showPreviewHeading(focus));
  const listHeight = wide
    ? availableHeight
    : Math.min(
        materialLines.length,
        availableHeight - previewChromeHeight - 1,
        Math.max(4, Math.ceil(availableHeight * 0.55)),
      );
  const previewHeight = Math.max(1, availableHeight - (wide ? 0 : listHeight) - previewChromeHeight);
  return { materialLines, footerLines, wide, listWidth, previewWidth, availableHeight, listHeight, previewHeight };
}

function mouseWheelRegion(
  model: GuidedPublishModel,
  selection: SelectionState,
  focus: FocusTarget | undefined,
  dimensions: { columns: number; rows: number },
  event: PublishTerminalMouseWheel,
): 'list' | 'preview' | undefined {
  const layout = selectionLayout(model, selection, focus, dimensions);
  const row = event.y - 1;
  const column = event.x - 1;
  if (row < 0 || row >= layout.availableHeight || column < 0 || column >= dimensions.columns) return undefined;

  if (layout.wide) {
    if (column < layout.listWidth) return 'list';
    if (column >= layout.listWidth + 3) return 'preview';
    return undefined;
  }
  if (row < layout.listHeight) return 'list';

  const previewTop = layout.listHeight + 1 + Number(showPreviewHeading(focus));
  return row >= previewTop && row < previewTop + layout.previewHeight ? 'preview' : undefined;
}

function previewViewportHeight(
  model: GuidedPublishModel,
  selection: SelectionState,
  focus: FocusTarget | undefined,
  dimensions: { columns: number; rows: number },
): number {
  return selectionLayout(model, selection, focus, dimensions).previewHeight;
}

function showPreviewHeading(focus: FocusTarget | undefined): boolean {
  return focus?.kind !== 'checkpoint';
}

function maximumPreviewOffset(
  model: GuidedPublishModel,
  selection: SelectionState,
  focus: FocusTarget | undefined,
  dimensions: { columns: number; rows: number },
): number {
  const layout = selectionLayout(model, selection, focus, dimensions);
  return Math.max(0, renderPreview(model, selection, focus, layout.previewWidth).length - layout.previewHeight);
}

function dimWhenDisabled(value: string, disabled: boolean): string {
  return disabled ? chalk.dim(value) : value;
}

function focusMarker(focused: boolean): string {
  return focused ? '> ' : '  ';
}

function boldWhenFocused(value: string, focused: boolean): string {
  return focused ? chalk.bold(value) : value;
}

function sectionSelectionStatus(selected: number, total: number): string {
  return total === 0 ? 'none' : `${selected}/${total} selected`;
}

function selectionMaterialLines(
  model: GuidedPublishModel,
  selection: SelectionState,
  focus: FocusTarget | undefined,
  width: number,
): string[] {
  const summaryDetail =
    model.summary.state === 'empty' ? 'none' : model.summary.state === 'published' ? 'current' : model.summary.state;
  const summarySelectable = model.summary.state === 'pending' || model.summary.state === 'modified since publish';
  const notePending = model.note.content.trim().length > 0;
  const checkpointDue = model.checkpoint.state !== 'current';
  const overviewTotal = Number(summarySelectable) + Number(notePending);
  const selectedOverview = Number(summarySelectable && selection.summary) + Number(notePending && selection.note);

  return [
    chalk.bold('Selection'),
    dimWhenDisabled(
      `New findings — ${sectionSelectionStatus(selection.findingIndexes.size, model.findings.length)}`,
      model.findings.length === 0,
    ),
    ...model.findings.map(({ index, value }) => {
      const focused = focus?.kind === 'finding' && focus.index === index;
      const position = value.newLine ?? value.oldLine ?? '?';
      const displayPath = value.newPath || value.oldPath;
      const label = renderMarkdownTitleLabel(value.body, '(untitled finding)');
      return boldWhenFocused(
        ` ${focusMarker(focused)}${
          selection.findingIndexes.has(index) ? '[x]' : '[ ]'
        } ${label} · ${displayPath}:${position}`,
        focused,
      );
    }),
    '',
    dimWhenDisabled(
      `Thread replies — ${sectionSelectionStatus(selection.replyIndexes.size, model.replies.length)}`,
      model.replies.length === 0,
    ),
    ...model.replies.map(({ index, value }) => {
      const focused = focus?.kind === 'reply' && focus.index === index;
      const selected = selection.replyIndexes.has(index);
      const prefix = ` ${focusMarker(focused)}${selected ? '[x]' : '[ ]'} ${value.threadId}`;
      const row = `${prefix} ${renderMarkdownPreviewLabel(value.body, '(empty reply)')}`;
      const marker = ' +resolve';
      if (!selected || !value.resolve || stringWidth(prefix + marker) >= width) return boldWhenFocused(row, focused);
      const label = fitColumn(row, width - marker.length);
      return boldWhenFocused(label, focused) + chalk.dim(marker);
    }),
    '',
    dimWhenDisabled(`Overview — ${sectionSelectionStatus(selectedOverview, overviewTotal)}`, overviewTotal === 0),
    dimWhenDisabled(
      boldWhenFocused(
        ` ${focusMarker(focus?.kind === 'summary')}${selection.summary ? '[x]' : '[ ]'} Summary — ${summaryDetail}`,
        focus?.kind === 'summary',
      ),
      model.summary.state !== 'pending' && model.summary.state !== 'modified since publish',
    ),
    dimWhenDisabled(
      boldWhenFocused(
        ` ${focusMarker(focus?.kind === 'note')}${selection.note ? '[x]' : '[ ]'} Review note — ${
          notePending ? 'pending' : 'none'
        }`,
        focus?.kind === 'note',
      ),
      !notePending,
    ),
    '',
    dimWhenDisabled(
      `Review state — ${sectionSelectionStatus(Number(selection.checkpoint && checkpointDue), Number(checkpointDue))}`,
      !checkpointDue,
    ),
    dimWhenDisabled(
      boldWhenFocused(
        ` ${focusMarker(focus?.kind === 'checkpoint')}${selection.checkpoint ? '[x]' : '[ ]'} Checkpoint — ${
          checkpointDue ? (model.checkpoint.state === 'none' ? 'not recorded' : 'needs update') : 'current'
        }`,
        focus?.kind === 'checkpoint',
      ),
      !checkpointDue,
    ),
  ];
}

function renderSelection(
  model: GuidedPublishModel,
  selection: SelectionState,
  focus: FocusTarget | undefined,
  dimensions: { columns: number; rows: number },
  previewOffset: number,
): string {
  const layout = selectionLayout(model, selection, focus, dimensions);
  const { materialLines, footerLines } = layout;
  const previewHasHeading = showPreviewHeading(focus);
  const previewLines = renderPreview(model, selection, focus, layout.previewWidth);
  const contentLines = layout.wide
    ? (() => {
        const list = visibleListLines(materialLines, layout.listHeight);
        const offset = Math.min(Math.max(0, previewOffset), Math.max(0, previewLines.length - layout.previewHeight));
        const preview = [
          ...(previewHasHeading ? [chalk.bold('Preview')] : []),
          ...previewLines.slice(offset, offset + layout.previewHeight),
        ];
        return Array.from({ length: layout.availableHeight }, (_, index) => {
          const listLine = list[index] ?? '';
          const previewLine = preview[index] ?? '';
          return `${fitColumn(listLine, layout.listWidth)} │ ${previewLine}`;
        });
      })()
    : (() => {
        const constrainedLines = materialLines.map((line) => truncateColumn(line, dimensions.columns));
        const list = visibleListLines(constrainedLines, layout.listHeight);
        const offset = Math.min(Math.max(0, previewOffset), Math.max(0, previewLines.length - layout.previewHeight));
        const preview = previewLines.slice(offset, offset + layout.previewHeight);
        const previewPadding = Array.from({ length: layout.previewHeight - preview.length }, () => '');
        return [...list, '', ...(previewHasHeading ? [chalk.bold('Preview')] : []), ...preview, ...previewPadding];
      })();

  return [...contentLines, ...footerLines].join('\n');
}

function remainingDraftMessage(model: GuidedPublishModel, selection: SelectionState): string | null {
  const findings = model.findings.length - selection.findingIndexes.size;
  const replies = model.replies.length - selection.replyIndexes.size;
  if (findings === 0 && replies === 0) return null;
  const parts: string[] = [];
  if (findings > 0) parts.push(`${findings} ${findings === 1 ? 'finding' : 'findings'}`);
  if (replies > 0) parts.push(`${replies} ${replies === 1 ? 'reply' : 'replies'}`);
  return `${parts.join(' and ')} will remain as ${findings + replies === 1 ? 'a draft' : 'drafts'}.`;
}

function renderConfirmation(model: GuidedPublishModel, selection: SelectionState): string {
  const items: string[] = [];
  if (selection.findingIndexes.size > 0) {
    items.push(`${selection.findingIndexes.size} ${selection.findingIndexes.size === 1 ? 'finding' : 'findings'}`);
  }
  if (selection.replyIndexes.size > 0) {
    items.push(`${selection.replyIndexes.size} ${selection.replyIndexes.size === 1 ? 'reply' : 'replies'}`);
  }
  if (selection.summary) items.push('Summary');
  if (selection.note) items.push('Review note');
  if (selection.checkpoint) items.push('Checkpoint');
  if (selection.replyIndexes.size) {
    const count = model.replies.filter(({ index, value }) => selection.replyIndexes.has(index) && value.resolve).length;
    items.push(`Resolve after replying: ${count} of ${selection.replyIndexes.size}`);
  }
  if (items.length === 0) items.push('Nothing');

  const remaining = remainingDraftMessage(model, selection);
  const documents = unpublishedDocuments(model, selection);
  const warning = checkpointWarning(model, selection);
  return [
    'Publish:',
    '',
    ...items.map((item) => `  ${item}`),
    ...(remaining || documents.length > 0
      ? ['', ...(remaining ? [remaining] : []), ...documents.map((document) => `${document} will remain unpublished.`)]
      : []),
    ...(warning ? ['', chalk.yellow(warning)] : []),
    '',
    'Enter publish    Esc back',
  ].join('\n');
}

function toggleGroup(model: GuidedPublishModel, selection: SelectionState, group: FocusTarget['group']): void {
  if (group === 'findings') {
    if (selection.findingIndexes.size === model.findings.length) {
      selection.findingIndexes.clear();
      selection.checkpoint = false;
    } else {
      selection.findingIndexes = new Set(model.findings.map(({ index }) => index));
    }
  } else if (group === 'replies') {
    const available = model.replies.filter((reply) => !reply.missing);
    if (selection.replyIndexes.size === available.length) {
      selection.replyIndexes.clear();
      selection.checkpoint = false;
    } else {
      selection.replyIndexes = new Set(available.map(({ index }) => index));
    }
  } else if (group === 'documents') {
    const summarySelectable = model.summary.state === 'pending' || model.summary.state === 'modified since publish';
    const noteSelectable = model.note.content.trim().length > 0;
    const allSelected = (!summarySelectable || selection.summary) && (!noteSelectable || selection.note);
    if (allSelected) {
      if (summarySelectable) selection.summary = false;
      if (noteSelectable) selection.note = false;
      selection.checkpoint = false;
    } else {
      if (summarySelectable) selection.summary = true;
      if (noteSelectable) selection.note = true;
    }
  } else {
    selection.checkpoint = !selection.checkpoint;
    selection.checkpointExplicit = selection.checkpoint;
  }
}

function toggleFocused(selection: SelectionState, focus: FocusTarget): void {
  if (focus.kind === 'finding') {
    if (selection.findingIndexes.delete(focus.index)) selection.checkpoint = false;
    else selection.findingIndexes.add(focus.index);
  } else if (focus.kind === 'reply') {
    if (selection.replyIndexes.delete(focus.index)) selection.checkpoint = false;
    else selection.replyIndexes.add(focus.index);
  } else if (focus.kind === 'summary') {
    selection.summary = !selection.summary;
    if (!selection.summary) selection.checkpoint = false;
  } else if (focus.kind === 'note') {
    selection.note = !selection.note;
    if (!selection.note) selection.checkpoint = false;
  } else if (focus.kind === 'checkpoint') {
    selection.checkpoint = !selection.checkpoint;
    selection.checkpointExplicit = selection.checkpoint;
  }
}

export async function runGuidedPublish(
  model: GuidedPublishModel,
  terminal: PublishTerminal = createNodePublishTerminal(),
): Promise<PublishSelection | null> {
  requireInteractive(terminal);
  const displayModel = sanitizeGuidedPublishModel(model);

  await terminal.start();
  try {
    const selection = initialSelection(displayModel);
    const targets = focusTargets(displayModel);
    let focusIndex = 0;
    let confirming = false;
    let previewOffset = 0;

    while (true) {
      const focus = targets[focusIndex];
      const dimensions = terminal.dimensions();
      previewOffset = Math.min(previewOffset, maximumPreviewOffset(displayModel, selection, focus, dimensions));
      terminal.writeFrame(
        confirming
          ? renderConfirmation(displayModel, selection)
          : renderSelection(displayModel, selection, focus, dimensions, previewOffset),
      );
      const key = await terminal.readKey();
      if (key === 'interrupt') return null;
      if (key === 'escape') {
        if (confirming) {
          confirming = false;
          continue;
        }
        return null;
      }
      if (confirming) {
        if (key === 'enter') return toPublishSelection(displayModel, selection);
        continue;
      }
      if (key === 'enter') {
        confirming = true;
      } else if (key === 'toggle-resolve' && focus?.kind === 'reply') {
        const reply = displayModel.replies.find(({ index }) => index === focus.index)!;
        if (reply.resolved || reply.missing) continue;
        reply.value.resolve = !reply.value.resolve;
        previewOffset = 0;
      } else if (key === 'edit' && (focus?.kind === 'finding' || focus?.kind === 'reply')) {
        const draft = focusedDraft(model, focus);
        const result = await editDraftBody(
          terminal,
          draft.body,
          (width) => renderDraftContext(displayModel, focus, width),
          (body) => model.saveBody(focus.kind, focus.index, body),
        );
        if (result === null) return null;
        if (result !== undefined) {
          draft.body = result;
          focusedDraft(displayModel, focus).body = sanitizeTerminalText(result);
          previewOffset = 0;
        }
      } else if (key === 'space' && focus) {
        if (focus.kind === 'reply' && displayModel.replies.find(({ index }) => index === focus.index)?.missing)
          continue;
        toggleFocused(selection, focus);
      } else if (key === 'toggle-group' && focus) {
        toggleGroup(displayModel, selection, focus.group);
      } else if (key === 'up') {
        focusIndex = Math.max(0, focusIndex - 1);
        previewOffset = 0;
      } else if (key === 'down') {
        focusIndex = Math.min(targets.length - 1, focusIndex + 1);
        previewOffset = 0;
      } else if (key === 'page-up' || key === 'page-down') {
        const height = previewViewportHeight(displayModel, selection, focus, dimensions);
        const step = Math.min(height, Math.max(1, Math.floor(dimensions.rows / 3)));
        previewOffset += key === 'page-up' ? -step : step;
        previewOffset = Math.max(0, previewOffset);
      } else if (typeof key !== 'string' && key.kind === 'mouse-wheel') {
        const region = mouseWheelRegion(displayModel, selection, focus, dimensions, key);
        if (region === 'list') {
          focusIndex = Math.min(targets.length - 1, Math.max(0, focusIndex + (key.direction === 'down' ? 1 : -1)));
          previewOffset = 0;
        } else if (region === 'preview') {
          const step = Math.max(1, Math.floor(previewViewportHeight(displayModel, selection, focus, dimensions) / 3));
          const maximumOffset = maximumPreviewOffset(displayModel, selection, focus, dimensions);
          previewOffset = Math.min(
            maximumOffset,
            Math.max(0, previewOffset + (key.direction === 'down' ? step : -step)),
          );
        }
      }
    }
  } finally {
    await terminal.stop();
  }
}

export async function runStalePublishPrompt(
  terminal: PublishTerminal = createNodePublishTerminal(),
  changedThreads?: string[],
): Promise<'refresh' | 'cancel'> {
  requireInteractive(terminal);
  await terminal.start();
  try {
    let refreshFocused = true;
    while (true) {
      terminal.writeFrame(
        [
          changedThreads?.length
            ? `Selected threads changed or disappeared: ${sanitizeTerminalText(changedThreads.join(', '))}. Refresh and review your replies again.`
            : 'This review bundle is stale and its previews may no longer match the target.',
          '',
          `${refreshFocused ? '> ' : '  '}Refresh bundle`,
          `${refreshFocused ? '  ' : '> '}Cancel`,
        ].join('\n'),
      );
      const key = await terminal.readKey();
      if (key === 'escape' || key === 'interrupt') return 'cancel';
      if (key === 'up' || key === 'down') refreshFocused = !refreshFocused;
      if (key === 'enter') return refreshFocused ? 'refresh' : 'cancel';
    }
  } finally {
    await terminal.stop();
  }
}
