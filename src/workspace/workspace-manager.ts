import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import Handlebars from 'handlebars';
import type {
  BundleLocal,
  BundleOutputs,
  BundlePublishedAction,
  BundleState,
  BundleThreadItem,
  OutputState,
  PrepareSummary,
  ReviewCommit,
  ReviewDiff,
  ReviewTarget,
  ReviewTask,
  ReviewThread,
  ReviewVersion,
  WorkspaceBundle,
} from '../core/types.js';
import { formatTargetKind } from '../core/display.js';
import { sameCommitSha } from '../core/commits.js';
import { isRevpackAuthoredComment } from '../providers/comment-attribution.js';
import { formatTargetDisplayId } from '../providers/display.js';
import { WorkspaceError } from '../core/errors.js';
import { type FileEntry as PatchFileEntry, parsePatch } from './patch-parser.js';
import { extractDiffContext, formatDiffPositionLabel } from './diff-context.js';
import type { GitHelper } from './git-helper.js';
import { computeContentHash, computeThreadDigest, DIGEST_VERSION } from './thread-digest.js';
import {
  canonicalThreadComments,
  firstNonSystemComment,
  isSystemOnlyThread,
  latestNonSystemComment,
  nonSystemThreadComments,
} from './thread-utils.js';
import { sanitizeDescriptionForAgent } from './checkpoint.js';

/**
 * Map from provider thread ID to stable T-NNN short ID, including reserved IDs.
 */
export type ThreadIndex = Map<string, string>;

interface PendingOutput {
  name: string;
  count?: number;
  hash: string;
}

export interface RemoveBundleOptions {
  discardOutputs?: boolean;
  confirmDiscard?: (pending: readonly PendingOutput[]) => Promise<boolean>;
}

const OUTPUT_FILENAMES = ['replies.json', 'new-findings.json', 'summary.md', 'note.md', 'review.md'] as const;
const DEFAULT_REVIEW_NOTE_PATH = '.revpack/outputs/note.md';

const OUTPUT_STATE_KEYS = {
  'summary.md': 'summary',
} as const;

interface InstructionRoute {
  modeLabel: string;
  primaryWork: string;
  required: string[];
  skipped: Array<{ path: string; reason: string }>;
  proactiveReview: boolean;
}

interface ContextTemplateView {
  target: {
    typeLabel: string;
    kind: string;
    displayId: string;
    title: string;
    repository: string;
    author: string;
    sourceBranch: string;
    targetBranch: string;
    state: string;
    webUrl?: string;
  };
  checkpoint?: {
    hasCheckpoint: boolean;
    createdAt?: string;
    headSha?: string;
    currentTargetHeadSha?: string;
    targetCodeChanged: string;
    threadsChanged: string;
    descriptionChanged: string;
    localHeadSha?: string;
    guidance: string[];
  };
  runMode: {
    modeLabel: string;
    primaryWork: string;
  };
  incremental: boolean;
  readingOrder: string[];
  requiredInstructions: string[];
  skippedInstructions: Array<{ path: string; reason: string }>;
  activeThreadCount: number;
  resolvedThreadCount: number;
  changedFilesTitle: string;
  changedFilesIntro?: string;
  changedFiles: Array<{ path: string; status: string; added: string; removed: string }>;
  hasCommitList: boolean;
  hasTaskList: boolean;
  tasksUnavailable: boolean;
  incrementalChangedFiles: Array<{ path: string; status: string; added: string; removed: string }>;
  changedThreads?: {
    title: string;
    intro: string;
    rows: Array<{ shortId: string; status: string; location: string; summary: string }>;
  };
  activeThreads: Array<{
    shortId: string;
    flags: string;
    author: string;
    location: string;
    summary: string;
  }>;
  previousActions: Array<{
    actionLabel: string;
    location: string;
    severity: string;
    category: string;
    title: string;
  }>;
}

interface InstructionTemplateView {
  suggestionFence: 'suggestion' | 'suggestion:-0+0';
  suggestionSupportsRangeOffsets: boolean;
  useBitbucketHandoverMarkdown: boolean;
}

function buildInstructionRoute(
  prepareSummary: PrepareSummary | undefined,
  hasActiveThreads: boolean,
): InstructionRoute {
  const freshReview = !prepareSummary?.checkpoint;
  const targetCodeChanged = prepareSummary?.comparison.targetCodeChangedSinceCheckpoint === true;
  const threadsChanged = prepareSummary?.comparison.threadsChangedSinceCheckpoint === true;
  const proactiveReview = freshReview || targetCodeChanged;
  const required = [
    '`.revpack/instructions/00-review-contract.md`',
    '`.revpack/instructions/01-review-workflow-and-outputs.md`',
  ];
  const skipped: Array<{ path: string; reason: string }> = [];

  if (hasActiveThreads && (proactiveReview || threadsChanged)) {
    required.push('`.revpack/instructions/02-thread-replies.md`');
  } else if (!hasActiveThreads) {
    skipped.push({
      path: '`.revpack/instructions/02-thread-replies.md`',
      reason: 'skip, no active review threads',
    });
  } else {
    skipped.push({
      path: '`.revpack/instructions/02-thread-replies.md`',
      reason: 'skip, no thread/reply updates since the last checkpoint',
    });
  }

  if (proactiveReview) {
    required.push('`.revpack/instructions/03-new-findings-and-anchors.md`');
    required.push('`.revpack/instructions/04-suggestions-and-agent-handover.md`');
    required.push('`.revpack/instructions/05-review-note.md`');
    required.push('`.revpack/instructions/06-summary.md`');
  } else {
    skipped.push({
      path: '`.revpack/instructions/03-new-findings-and-anchors.md`',
      reason: 'skip, no new target code to review proactively',
    });
    skipped.push({
      path: '`.revpack/instructions/05-review-note.md`',
      reason: 'skip, no MR/PR-level synthesis pass is expected',
    });
    skipped.push({
      path: '`.revpack/instructions/06-summary.md`',
      reason: 'skip, no code-change summary update is expected',
    });
  }

  required.push('`.revpack/instructions/07-final-checks.md`');

  if (freshReview) {
    return {
      modeLabel: 'Fresh review',
      primaryWork: 'Review the MR/PR changes, address active review threads, and write the review outputs.',
      required,
      skipped,
      proactiveReview,
    };
  }

  if (targetCodeChanged) {
    return {
      modeLabel: 'Incremental code review',
      primaryWork:
        'Review changes since the last checkpoint first, re-check relevant thread updates, and update the review outputs. Valid MR/PR findings found outside the checkpoint delta may still be reported when they are concrete, non-duplicate, and anchorable.',
      required,
      skipped,
      proactiveReview,
    };
  }

  if (threadsChanged) {
    return {
      modeLabel: 'Thread follow-up',
      primaryWork:
        'Re-check updated active review threads and pending outputs. Do not perform a proactive code review unless requested.',
      required,
      skipped,
      proactiveReview,
    };
  }

  return {
    modeLabel: 'Outputs-only follow-up',
    primaryWork: 'Inspect pending outputs, if any. Do not perform a new review unless requested.',
    required,
    skipped,
    proactiveReview,
  };
}

export class WorkspaceManager {
  private readonly workingDir: string;
  private readonly baseDir: string;

  constructor(workingDir: string) {
    this.workingDir = workingDir;
    this.baseDir = path.join(workingDir, '.revpack');
  }

  get bundlePath(): string {
    return this.baseDir;
  }

  // ─── Bundle creation ────────────────────────────────────

  /**
   * Assign new numbers in provider order without recycling any previous binding.
   */
  static buildThreadIndex(allThreads: ReviewThread[], previous?: BundleState['threads']): ThreadIndex {
    const index: ThreadIndex = new Map();
    const assigned = new Set<string>();
    let last = 0;
    for (const { shortId, providerThreadId } of [...(previous?.items ?? []), ...(previous?.retired ?? [])]) {
      const number = Number(shortId.slice(2));
      if (
        !/^T-\d{3,}$/.test(shortId) ||
        !Number.isSafeInteger(number) ||
        assigned.has(shortId) ||
        index.has(providerThreadId)
      ) {
        throw new WorkspaceError('Cannot refresh a bundle with invalid or duplicate thread IDs.');
      }
      assigned.add(shortId);
      index.set(providerThreadId, shortId);
      last = Math.max(last, number);
    }
    for (const { threadId } of allThreads) {
      if (!index.has(threadId)) index.set(threadId, `T-${String(++last).padStart(3, '0')}`);
    }
    return index;
  }

  async createBundle(
    target: ReviewTarget,
    threads: ReviewThread[],
    diffs: ReviewDiff[],
    versions: ReviewVersion[],
    threadIndex: ThreadIndex,
    options?: {
      latestPatchContent?: string;
      resolvedThreads?: ReviewThread[];
      commits?: ReviewCommit[];
      tasks?: ReviewTask[];
    },
  ): Promise<WorkspaceBundle> {
    const preparedAt = new Date().toISOString();

    // Create directory structure
    await this.ensureDir(this.baseDir);
    await this.ensureDir(path.join(this.baseDir, 'threads'));
    await this.ensureDir(path.join(this.baseDir, 'resolved-threads'));
    await this.ensureDir(path.join(this.baseDir, 'diffs'));
    await this.ensureDir(path.join(this.baseDir, 'outputs'));
    await this.ensureDir(path.join(this.baseDir, 'schemas'));

    const bundle: WorkspaceBundle = {
      preparedAt,
      target,
      threads,
      diffs,
      versions,
      bundlePath: this.baseDir,
      outputDir: path.join(this.baseDir, 'outputs'),
    };

    await this.writeDescription(target.description);
    await this.writeCommitList(options?.commits ?? []);
    await this.writeTaskList(options?.tasks ?? [], [...threads, ...(options?.resolvedThreads ?? [])], threadIndex);

    // Write thread files
    await this.clearThreadFiles('threads');
    await this.clearThreadFiles('resolved-threads');
    await this.writeThreads(threads, threadIndex, target.diffRefs.headSha);
    await this.writeThreads(options?.resolvedThreads ?? [], threadIndex, target.diffRefs.headSha, 'resolved-threads');

    // Write diffs and diff bundle artifacts
    await this.writeDiffs(diffs, options?.latestPatchContent);
    await this.writeDiffBundle();

    await this.writeSchemaReferences();

    // Write .gitignore to exclude bundle from version control
    await this.writeGitignore();

    return bundle;
  }

  // ─── Bundle state management (bundle.json) ──────────────

  async loadBundleState(): Promise<BundleState | null> {
    const bundlePath = path.join(this.baseDir, 'bundle.json');
    try {
      const data = await fs.readFile(bundlePath, 'utf-8');
      return JSON.parse(data) as BundleState;
    } catch {
      return null;
    }
  }

  async saveBundleState(state: BundleState): Promise<void> {
    await this.ensureDir(this.baseDir);
    await this.writeJson(path.join(this.baseDir, 'bundle.json'), state);
  }

  /**
   * Build the BundleState from current prepare data and optional previous state.
   */
  buildBundleState(
    target: ReviewTarget,
    threads: ReviewThread[],
    versions: ReviewVersion[],
    threadIndex: ThreadIndex,
    prepareSummary: PrepareSummary,
    localMetadata: BundleLocal,
    previousActions?: BundlePublishedAction[],
    previousOutputs?: BundleOutputs,
    bundledThreads: ReviewThread[] = threads,
    options?: { hasCommitList?: boolean; hasTaskList?: boolean },
  ): BundleState {
    const latestVersionId = versions.length > 0 ? versions[0].versionId : undefined;
    const { repositoryRoot: _repositoryRoot, ...portableLocalMetadata } = localMetadata;

    // Build thread items with digests
    const threadItems: BundleThreadItem[] = bundledThreads
      .filter((t) => !isSystemOnlyThread(t))
      .map((t) => {
        const shortId = threadIndex.get(t.threadId) ?? '?';
        const latestComment = latestNonSystemComment(t);
        const threadDir = t.resolvable && t.resolved ? 'resolved-threads' : 'threads';
        return {
          shortId,
          providerThreadId: t.threadId,
          file: `.revpack/${threadDir}/${shortId}.json`,
          markdownFile: `.revpack/${threadDir}/${shortId}.md`,
          resolved: t.resolved,
          resolvable: t.resolvable,
          ...(t.outdated !== undefined ? { outdated: t.outdated } : {}),
          commentsCount: t.comments.length,
          latestCommentAt: latestComment?.createdAt ?? null,
          digest: computeThreadDigest(t),
        };
      });

    const currentIds = new Set(threadItems.map((item) => item.providerThreadId));
    const retired = [...threadIndex]
      .filter(([id]) => !currentIds.has(id))
      .map(([providerThreadId, shortId]) => ({ providerThreadId, shortId }));
    return {
      schemaVersion: 3,
      preparedAt: new Date().toISOString(),
      tool: { name: 'revpack', version: '0.2.0' },
      target: {
        provider: target.provider,
        repository: target.repository,
        type: target.targetType,
        id: target.targetId,
        title: target.title,
        descriptionPath: '.revpack/description.md',
        author: target.author,
        state: target.state,
        sourceBranch: target.sourceBranch,
        targetBranch: target.targetBranch,
        webUrl: target.webUrl,
        createdAt: target.createdAt,
        updatedAt: target.updatedAt,
        labels: target.labels,
        diffRefs: target.diffRefs,
        providerVersionId: latestVersionId,
      },
      local: portableLocalMetadata,
      prepare: prepareSummary,
      threads: {
        digestVersion: DIGEST_VERSION,
        digest: prepareSummary.current.threadsDigest,
        items: threadItems,
        ...(retired.length ? { retired } : {}),
      },
      outputs: {
        summary: previousOutputs?.summary ?? { path: '.revpack/outputs/summary.md' },
        review: { path: DEFAULT_REVIEW_NOTE_PATH },
      },
      publishedActions: previousActions ?? [],
      paths: {
        context: '.revpack/CONTEXT.md',
        contract: '.revpack/instructions/00-review-contract.md',
        instructions: '.revpack/INSTRUCTIONS.md',
        instructionsDir: '.revpack/instructions/',
        description: '.revpack/description.md',
        ...(options?.hasCommitList ? { commits: '.revpack/commits.md' } : {}),
        ...(options?.hasTaskList ? { tasks: '.revpack/tasks.md' } : {}),
        latestPatch: '.revpack/diffs/latest.patch',
        incrementalPatch: prepareSummary.comparison.targetCodeChangedSinceCheckpoint
          ? '.revpack/diffs/incremental.patch'
          : null,
        filesJson: '.revpack/diffs/files.json',
        anchorMapsDir: '.revpack/diffs/anchor-maps/',
        outputs: '.revpack/outputs',
      },
    };
  }

  /**
   * Append a published action to the current bundle state.
   */
  async appendPublishedAction(action: BundlePublishedAction): Promise<boolean> {
    const state = await this.loadBundleState();
    if (!state) return false;
    state.publishedActions.push(action);
    await this.saveBundleState(state);
    return true;
  }

  /**
   * Update the publish hash for a hash-tracked output file in bundle.json.
   */
  async updateOutputPublishState(outputKey: 'summary', hash: string, targetHeadSha: string): Promise<boolean> {
    const state = await this.loadBundleState();
    if (!state) return false;
    const entry = state.outputs[outputKey];
    entry.lastPublishedHash = hash;
    entry.lastPublishedAt = new Date().toISOString();
    entry.lastPublishedTargetHeadSha = targetHeadSha;
    await this.saveBundleState(state);
    return true;
  }

  /**
   * Compute the current state of an output file relative to its publish hash.
   */
  async getOutputState(outputKey: 'summary'): Promise<OutputState> {
    const state = await this.loadBundleState();
    if (!state) return 'empty';
    const entry = state.outputs[outputKey];
    const filePath = path.resolve(this.workingDir, entry.path);
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf-8');
    } catch {
      return 'empty';
    }
    if (!content.trim()) return 'empty';
    if (!entry.lastPublishedHash) return 'pending';
    const currentHash = computeContentHash(content);
    return currentHash === entry.lastPublishedHash ? 'published' : 'modified since publish';
  }

  /**
   * Compute whether a queue-style output file currently has content to publish.
   */
  async getPendingOutputState(_outputKey: 'review'): Promise<Extract<OutputState, 'empty' | 'pending'>> {
    const state = await this.loadBundleState();
    if (!state) return 'empty';
    const filePath = path.resolve(this.workingDir, DEFAULT_REVIEW_NOTE_PATH);
    try {
      const content = await fs.readFile(filePath, 'utf-8');
      return content.trim() ? 'pending' : 'empty';
    } catch {
      return 'empty';
    }
  }

  /** Check the draft files even if bundle.json is missing or damaged. */
  private async pendingOutputs(): Promise<PendingOutput[]> {
    const pending: PendingOutput[] = [];
    for (const name of OUTPUT_FILENAMES) {
      let content: string;
      try {
        content = await this.readOutput(name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new WorkspaceError(`Cannot check pending outputs because ${name} could not be read.`);
      }
      if (!content.trim()) continue;
      const hash = computeContentHash(content);
      if (name === 'summary.md') {
        const published = (await this.loadBundleState())?.outputs?.summary?.lastPublishedHash;
        if (published === hash) continue;
      }
      let count: number | undefined;
      if (name.endsWith('.json')) {
        try {
          const drafts: unknown = JSON.parse(content);
          if (Array.isArray(drafts)) {
            if (drafts.length === 0) continue;
            count = drafts.length;
          }
        } catch {
          // A partially written draft still needs protection.
        }
      }
      pending.push({ name, count, hash });
    }
    return pending;
  }

  async assertCanRemoveBundle({ discardOutputs, confirmDiscard }: RemoveBundleOptions = {}): Promise<void> {
    if (discardOutputs) return;
    const pending = await this.pendingOutputs();
    if (!pending.length) return;
    if (!confirmDiscard) {
      throw new WorkspaceError(
        `Pending outputs would be deleted: ${pending.map((draft) => draft.name).join(', ')}. ` +
          'Publish or save them first. To discard them, use `revpack clean --discard-outputs` or `revpack prepare --fresh --discard-outputs`.',
      );
    }
    if (!(await confirmDiscard(pending))) throw new WorkspaceError('Cancelled. Kept .revpack/ and its drafts.');
    // An agent may have edited a draft while the prompt was open.
    if (!isDeepStrictEqual(pending, await this.pendingOutputs())) {
      throw new WorkspaceError('Drafts changed during confirmation. Review them and try again.');
    }
  }

  async removeBundle(options?: RemoveBundleOptions): Promise<void> {
    await this.assertCanRemoveBundle(options);
    await fs.rm(this.baseDir, { recursive: true, force: true });
  }

  async hasPendingReplies(): Promise<boolean> {
    try {
      const entries: unknown = JSON.parse(await this.readOutput('replies.json'));
      return !Array.isArray(entries) || entries.length > 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new WorkspaceError('Cannot switch review targets because replies.json could not be read.');
    }
  }

  /**
   * Discard pending output files.
   */
  async discardOutputs(): Promise<void> {
    const outputDir = path.join(this.baseDir, 'outputs');
    for (const name of OUTPUT_FILENAMES) {
      const filePath = path.join(outputDir, name);
      try {
        await fs.rm(filePath, { force: true });
      } catch {
        /* outputs dir may not exist yet */
      }
    }
  }

  /**
   * Prefill an output file with published remote content, but only if the file
   * is currently empty. This lets agents see and update existing content in
   * incremental mode without triggering a "changed" state on the next status
   * check (the publish hash stays matched).
   */
  async prefillOutputIfEmpty(filename: string, content: string): Promise<void> {
    const filePath = path.join(this.baseDir, 'outputs', filename);
    try {
      const existing = await fs.readFile(filePath, 'utf-8');
      if (existing.trim()) return; // already has content — don't overwrite
    } catch {
      // File doesn't exist — write it
    }
    await fs.writeFile(filePath, content, 'utf-8');

    // Update the publish hash so status doesn't detect this as "pending"
    const state = await this.loadBundleState();
    if (state) {
      const outputKey = OUTPUT_STATE_KEYS[filename as keyof typeof OUTPUT_STATE_KEYS] ?? null;
      if (outputKey) {
        const entry = state.outputs[outputKey];
        entry.lastPublishedHash = computeContentHash(content);
        await this.saveBundleState(state);
      }
    }
  }

  /**
   * Write the sanitized MR/PR description to description.md.
   * Strips the hidden revpack state block so agents never see it.
   */
  async writeDescription(description: string): Promise<void> {
    const sanitized = sanitizeDescriptionForAgent(description ?? '');
    const descPath = path.join(this.baseDir, 'description.md');
    await fs.writeFile(descPath, sanitized, 'utf-8');
  }

  private async writeTaskList(tasks: ReviewTask[], threads: ReviewThread[], threadIndex: ThreadIndex): Promise<void> {
    const taskPath = path.join(this.baseDir, 'tasks.md');
    if (!tasks.length) {
      await fs.rm(taskPath, { force: true });
      return;
    }

    const threadByComment = new Map<string, string>();
    for (const thread of threads) {
      const shortId = threadIndex.get(thread.threadId);
      if (!shortId) continue;
      for (const comment of thread.comments) threadByComment.set(comment.id, shortId);
    }

    const lines = ['# Review tasks', '', 'Read-only context. Verify each concern against the code.', ''];
    for (const task of tasks) {
      const label = task.id ? `Task #${task.id}` : 'Task';
      const thread = task.commentId && threadByComment.get(task.commentId);
      const reference = task.commentId ? ` (${thread ? `${thread}, ` : ''}comment #${task.commentId})` : '';
      const body = task.body.trim().replace(/\r?\n/g, '\n  ') || '(no description)';
      lines.push(`- [${task.resolved ? 'x' : ' '}] ${label}${reference} — ${body}`);
    }
    await fs.writeFile(taskPath, lines.join('\n') + '\n', 'utf-8');
  }

  async writeCommitList(commits: ReviewCommit[]): Promise<void> {
    const commitPath = path.join(this.baseDir, 'commits.md');
    if (commits.length === 0) {
      await fs.rm(commitPath, { force: true });
      return;
    }

    const lines: string[] = [
      '# Commit List',
      '',
      'Commit messages are intent context only. Verify behavior against the diff and source code.',
      '',
    ];

    for (const commit of commits) {
      const author = commit.authorName.trim() || 'unknown author';
      const date = commit.authorDate.trim() || 'unknown date';
      lines.push(`## ${commit.shortSha} - ${author} - ${date}`);
      lines.push('');
      lines.push(commit.message.trim());
      lines.push('');
    }

    await fs.writeFile(commitPath, lines.join('\n').trimEnd() + '\n', 'utf-8');
  }

  /**
   * Remove entries from replies.json whose T-NNN no longer maps to
   * a known provider thread. Called on incremental runs to prevent
   * stale replies from being published to the wrong thread.
   */
  async pruneStaleReplies(knownThreadIds: Set<string>, threadIndex: ThreadIndex): Promise<number> {
    const repliesPath = path.join(this.baseDir, 'outputs', 'replies.json');
    let raw: string;
    try {
      raw = await fs.readFile(repliesPath, 'utf-8');
    } catch {
      return 0; // no replies file
    }

    let entries: { threadId: string; body: string; resolve?: boolean }[];
    try {
      entries = JSON.parse(raw) as { threadId: string; body: string; resolve?: boolean }[];
      if (!Array.isArray(entries)) return 0;
    } catch {
      return 0;
    }

    const before = entries.length;
    // Build reverse map: T-NNN → SHA
    const reverseIndex = new Map<string, string>();
    for (const [sha, shortId] of threadIndex) {
      reverseIndex.set(shortId, sha);
    }
    const kept = entries.filter((e) => {
      const normalized = e.threadId.trim().toUpperCase();
      // Resolve T-NNN → SHA using the reverse index, fall back to raw ID
      const sha = reverseIndex.get(normalized) ?? e.threadId.trim();
      return knownThreadIds.has(sha);
    });

    if (kept.length < before) {
      await fs.writeFile(repliesPath, JSON.stringify(kept, null, 2), 'utf-8');
    }
    return before - kept.length;
  }

  // ─── Output helpers ─────────────────────────────────────

  async writeOutput(filename: string, content: string): Promise<string> {
    const outputPath = path.join(this.baseDir, 'outputs', filename);
    await fs.writeFile(outputPath, content, 'utf-8');
    return outputPath;
  }

  async readOutput(filename: string): Promise<string> {
    const outputPath = path.join(this.baseDir, 'outputs', filename);
    return fs.readFile(outputPath, 'utf-8');
  }

  /**
   * Resolve a T-NNN short reference to the full thread SHA.
   * Uses the provided thread index if available, falls back to reading thread JSON files on disk.
   * Returns the input unchanged if it doesn't match the T-NNN pattern.
   */
  async resolveThreadRef(ref: string, threadIndex?: ThreadIndex): Promise<string> {
    const match = ref.match(/^T-(\d{3,})$/i);
    if (!match) return ref; // already a full ID or other format

    const normalised = ref.toUpperCase();

    // Look up in the thread index (reverse: shortId → SHA)
    if (threadIndex) {
      for (const [sha, shortId] of threadIndex) {
        if (shortId === normalised) return sha;
      }
    }

    // Fallback: read the thread JSON file from disk
    let threadId: string | undefined;
    for (const threadDir of ['threads', 'resolved-threads']) {
      try {
        const jsonPath = path.join(this.baseDir, threadDir, `${normalised}.json`);
        const data = await fs.readFile(jsonPath, 'utf-8');
        const thread = JSON.parse(data) as { threadId?: string };
        if (typeof thread.threadId === 'string') {
          threadId = thread.threadId;
          break;
        }
      } catch {
        // File not found or invalid JSON
      }
    }
    if (!threadId) {
      throw new Error(
        `Cannot resolve thread reference "${ref}" — not found in thread index, threads/, or resolved-threads/ folder`,
      );
    }
    return threadId;
  }

  /**
   * Write CONTEXT.md - the agent-readable context file.
   * Contains MR/PR summary, task routing, prepare state, bundle contents, threads, and actions.
   * Does NOT contain output schemas, severity definitions, or positional tutorials.
   */
  async writeContext(
    target: ReviewTarget,
    threads: ReviewThread[],
    diffs: ReviewDiff[],
    threadIndex: ThreadIndex,
    options?: {
      prepareSummary?: PrepareSummary;
      publishedActions?: BundlePublishedAction[];
      changedThreadIds?: Set<string>;
      allThreads?: ReviewThread[];
      hasCommitList?: boolean;
      hasTaskList?: boolean;
      tasksUnavailable?: boolean;
    },
  ): Promise<string> {
    const view = await this.buildContextTemplateView(target, threads, diffs, threadIndex, options);
    const content = await this.renderContextTemplate(view);
    const contextPath = path.join(this.baseDir, 'CONTEXT.md');
    await fs.writeFile(contextPath, content, 'utf-8');

    // Also write instruction files (INSTRUCTIONS.md and instructions/*.md)
    await this.writeInstructions(target);
    return contextPath;
  }

  private async buildContextTemplateView(
    target: ReviewTarget,
    threads: ReviewThread[],
    diffs: ReviewDiff[],
    threadIndex: ThreadIndex,
    options?: {
      prepareSummary?: PrepareSummary;
      publishedActions?: BundlePublishedAction[];
      changedThreadIds?: Set<string>;
      allThreads?: ReviewThread[];
      hasCommitList?: boolean;
      hasTaskList?: boolean;
      tasksUnavailable?: boolean;
    },
  ): Promise<ContextTemplateView> {
    const activeThreads = threads.filter((t) => !t.resolved);
    const isIncrementalCodeReview = options?.prepareSummary?.comparison.targetCodeChangedSinceCheckpoint === true;
    const hasCommitList = options?.hasCommitList ?? false;
    const hasTaskList = options?.hasTaskList ?? false;
    const allThreads = options?.allThreads ?? threads;
    const resolvedThreads = allThreads.filter((t) => t.resolved);

    const tableCell = (value: string): string => value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');

    // Format a thread's file position as a markdown-friendly location string.
    const threadLocation = (t: ReviewThread): string => {
      if (!t.position?.filePath) return 'target';
      const lineNum = t.position.newLine ?? t.position.oldLine;
      return `\`${tableCell(t.position.filePath)}\`${lineNum ? `:${lineNum}` : ''}`;
    };

    // Strip the bot-published marker and find the first meaningful line of a comment body.
    // For revpack findings, skip the severity/category metadata line (e.g. "_🔴 High_ | _security_").
    const cleanSnippet = (body: string, maxLen: number): string => {
      const lines = body.replace(/^\s*<!-- revpack -->\s*\n?/, '').split('\n');
      const meaningful = lines.find((l) => {
        const trimmed = l.trim();
        if (!trimmed) return false;
        // Skip lines that are only severity/category badges like "_🔴 High_ | _security_"
        return !/^_[^_]+_(\s*\|\s*_[^_]+_)*\s*$/.test(trimmed);
      });
      return tableCell(meaningful?.trim().slice(0, maxLen) ?? '');
    };

    const diffStatus = (d: ReviewDiff): string =>
      d.newFile ? 'added' : d.deletedFile ? 'deleted' : d.renamedFile ? 'renamed' : 'modified';

    const fileSummary = (file: PatchFileEntry): { added: string; removed: string } => {
      if (file.binary) return { added: '—', removed: '—' };
      return {
        added: `+${file.lines.filter((line) => line.type === 'added').length}`,
        removed: `−${file.lines.filter((line) => line.type === 'removed').length}`,
      };
    };

    const incrementalFiles = async (): Promise<
      Array<{ path: string; status: string; added: string; removed: string }>
    > => {
      try {
        const patch = await fs.readFile(path.join(this.baseDir, 'diffs', 'incremental.patch'), 'utf-8');
        const parsed = parsePatch(patch);
        return parsed.files.map((f) => ({
          path: f.newPath || f.oldPath,
          status: f.status,
          ...fileSummary(f),
        }));
      } catch {
        return [];
      }
    };

    // Derive SELF/REPLIED from revpack's hidden marker or terminal attribution footer.
    const selfThreadIds = new Set<string>();
    const repliedThreadIds = new Set<string>();
    for (const t of threads) {
      const nonSystem = nonSystemThreadComments(t);
      if (nonSystem.length > 0 && isRevpackAuthoredComment(nonSystem[0].body)) {
        selfThreadIds.add(t.threadId);
      } else if (nonSystem.some((c) => isRevpackAuthoredComment(c.body))) {
        repliedThreadIds.add(t.threadId);
      }
    }

    const isLocal = target.provider === 'local';
    const targetKind = formatTargetKind(target);
    const targetDisplayId = formatTargetDisplayId(target);
    const targetTypeLabel = {
      gitlab: 'GitLab merge request',
      github: 'GitHub pull request',
      'bitbucket-cloud': 'Bitbucket Cloud pull request',
      local: 'Local Git review',
    }[target.provider];

    const ps = options?.prepareSummary;
    let checkpoint: ContextTemplateView['checkpoint'];
    if (ps) {
      const guidance: string[] = [];
      if (ps.checkpoint) {
        if (ps.comparison.targetCodeChangedSinceCheckpoint) {
          guidance.push('Target code has changed since the last review checkpoint.');
          guidance.push(
            'Focus proactive review on the code changes since the last checkpoint and on relevant thread updates.',
          );
          guidance.push(
            'Important: incremental mode limits where you should spend most of your review effort; it does not limit what you may report. If you discover a concrete, non-duplicate issue introduced, exposed, or made worse by the current MR/PR, report it even when the relevant line is outside the checkpoint delta.',
          );
        } else if (ps.comparison.threadsChangedSinceCheckpoint) {
          guidance.push(
            'No target code changes since the last review checkpoint, but threads or replies have been updated.',
          );
          guidance.push(
            'Focus on updated active review threads, newly added replies, and pending outputs. Do not perform a full proactive code review unless requested.',
          );
        } else {
          guidance.push('No target code or thread/reply changes since the last review checkpoint.');
          guidance.push(
            'Focus on pending outputs, if any. Do not perform a full proactive code review unless requested.',
          );
        }

        checkpoint = {
          hasCheckpoint: true,
          createdAt: ps.checkpoint.createdAt,
          headSha: ps.checkpoint.headSha,
          currentTargetHeadSha: ps.current.targetHeadSha,
          targetCodeChanged: ps.comparison.targetCodeChangedSinceCheckpoint ? 'yes' : 'no',
          threadsChanged:
            ps.comparison.threadsChangedSinceCheckpoint != null
              ? ps.comparison.threadsChangedSinceCheckpoint
                ? 'yes'
                : 'no'
              : 'unknown',
          descriptionChanged:
            ps.comparison.descriptionChangedSinceCheckpoint != null
              ? ps.comparison.descriptionChangedSinceCheckpoint
                ? 'yes'
                : 'no'
              : 'unknown',
          localHeadSha: ps.current.localHeadSha,
          guidance,
        };
      } else {
        checkpoint = {
          hasCheckpoint: false,
          targetCodeChanged: 'unknown',
          threadsChanged: 'unknown',
          descriptionChanged: 'unknown',
          guidance: [
            'No previous revpack review checkpoint was found for this MR/PR.',
            'Treat this as a fresh review.',
          ],
        };
      }
    }

    const activeThreadCount = activeThreads.length;
    const instructionRoute = buildInstructionRoute(ps, activeThreadCount > 0);
    const readingOrder = this.buildContextReadingOrder(
      isIncrementalCodeReview,
      instructionRoute.proactiveReview,
      target.description,
      hasCommitList,
      hasTaskList,
      activeThreadCount > 0,
    );
    const incrementalChangedFiles = isIncrementalCodeReview ? await incrementalFiles() : [];

    const changedThreads = this.buildChangedThreadsForContext(
      options?.changedThreadIds,
      options?.allThreads ?? threads,
      threadIndex,
      isIncrementalCodeReview,
      threadLocation,
      cleanSnippet,
    );

    return {
      target: {
        typeLabel: targetTypeLabel,
        kind: targetKind,
        displayId: targetDisplayId,
        title: tableCell(target.title),
        repository: tableCell(target.repository),
        author: isLocal ? tableCell(target.author) : `@${tableCell(target.author)}`,
        sourceBranch: tableCell(target.sourceBranch),
        targetBranch: tableCell(target.targetBranch),
        state: tableCell(target.state),
        webUrl: target.webUrl,
      },
      checkpoint,
      runMode: {
        modeLabel: instructionRoute.modeLabel,
        primaryWork: instructionRoute.primaryWork,
      },
      incremental: isIncrementalCodeReview,
      readingOrder,
      requiredInstructions: instructionRoute.required,
      skippedInstructions: instructionRoute.skipped,
      activeThreadCount,
      resolvedThreadCount: resolvedThreads.length,
      changedFilesTitle: isIncrementalCodeReview ? 'Files Changed in Current MR/PR' : 'Changed Files',
      changedFilesIntro: isIncrementalCodeReview
        ? 'These files are part of the full MR/PR diff. Use them for context, anchoring, duplicate checks, and verification when needed. This is a derived orientation summary; `.revpack/diffs/files.json` is the authoritative changed-file index.'
        : 'This is a derived orientation summary. `.revpack/diffs/files.json` is the authoritative changed-file index.',
      changedFiles: diffs.map((d) => {
        const parsedFile = parsePatch(WorkspaceManager.diffToGitPatch(d)).files[0];
        return {
          path: tableCell(d.newPath || d.oldPath),
          status: diffStatus(d),
          ...(parsedFile ? fileSummary(parsedFile) : { added: '+0', removed: '−0' }),
        };
      }),
      hasCommitList,
      hasTaskList,
      tasksUnavailable: options?.tasksUnavailable ?? false,
      incrementalChangedFiles: incrementalChangedFiles.map((f) => ({ ...f, path: tableCell(f.path) })),
      changedThreads,
      activeThreads: activeThreads.map((t) => {
        const prefix = threadIndex.get(t.threadId) ?? '?';
        const badges: string[] = [];
        if (selfThreadIds.has(t.threadId)) badges.push('SELF');
        if (repliedThreadIds.has(t.threadId)) badges.push('REPLIED');
        const firstComment = firstNonSystemComment(t);
        return {
          shortId: prefix,
          flags: badges.length > 0 ? badges.join(', ') : '',
          author: tableCell(firstComment?.author ?? '?'),
          location: threadLocation(t),
          summary: cleanSnippet(firstComment?.body ?? '', 80),
        };
      }),
      previousActions:
        options?.publishedActions?.map((a) => {
          const actionLabel = a.type === 'reply' ? 'Reply' : a.type === 'finding' ? 'Finding' : 'Resolve';
          const loc = a.location
            ? `\`${tableCell(a.location.newPath || a.location.oldPath || '')}\`:${a.location.newLine ?? a.location.oldLine ?? '?'}`
            : tableCell(a.providerThreadId ?? '');
          return {
            actionLabel,
            location: loc,
            severity: tableCell(a.severity ?? ''),
            category: tableCell(a.category ?? ''),
            title: tableCell(a.title ?? ''),
          };
        }) ?? [],
    };
  }

  private buildContextReadingOrder(
    isIncrementalCodeReview: boolean,
    proactiveReview: boolean,
    description: string,
    hasCommitList: boolean,
    hasTaskList: boolean,
    hasActiveThreads: boolean,
  ): string[] {
    const order = [
      'Read the files listed in **Required Formal Review Instructions for This Run**.',
      'Read applicable `REVIEW.md` guidance as described in **Formal review guidance**.',
      'Read existing drafts in `.revpack/outputs/`, if present, and follow the rerun rules in the workflow instructions.',
    ];
    if (proactiveReview && description && sanitizeDescriptionForAgent(description)) {
      order.push('Read `.revpack/description.md` for the stated problem and intended outcome.');
    }
    if (proactiveReview && hasCommitList) {
      order.push('Read `.revpack/commits.md` for commit-message intent context.');
    }
    if (hasTaskList) {
      order.push('Read `.revpack/tasks.md` for open and completed review tasks. Treat tasks as context only.');
    }

    if (isIncrementalCodeReview) {
      return [
        ...order,
        'Read `.revpack/diffs/incremental.patch` to understand what changed since the last checkpoint.',
        ...(hasActiveThreads ? ['Read relevant changed or active review thread files in `.revpack/threads/`.'] : []),
        'Use `.revpack/diffs/latest.patch` only for full MR/PR context when needed.',
        'Use `.revpack/diffs/files.json` to locate relevant per-file patch paths for the incremental change, thread updates, or a concrete concern you are verifying.',
        'Use the per-file Anchor Maps listed in `.revpack/diffs/files.json` to choose valid review anchors before creating findings.',
        'Inspect checked-out source files when needed to understand the new branch state.',
      ];
    }

    if (hasActiveThreads) {
      order.push(
        'Read relevant active review thread files in `.revpack/threads/` when the current run requires thread work.',
      );
    }

    if (proactiveReview) {
      order.push(
        'Use `.revpack/diffs/files.json` to understand which files changed and to locate the relevant per-file patch paths.',
        'Use `.revpack/diffs/latest.patch` for the overall change and cross-file context.',
        'Use the patch paths listed in `.revpack/diffs/files.json` for focused review of individual changed files.',
        'Use the per-file Anchor Maps listed in `.revpack/diffs/files.json` to choose valid review anchors before creating findings.',
        'Inspect checked-out source files when needed to understand the new branch state.',
      );
    }

    return order;
  }

  private buildChangedThreadsForContext(
    changedThreadIds: Set<string> | undefined,
    threads: ReviewThread[],
    threadIndex: ThreadIndex,
    isIncrementalCodeReview: boolean,
    threadLocation: (thread: ReviewThread) => string,
    cleanSnippet: (body: string, maxLen: number) => string,
  ): ContextTemplateView['changedThreads'] {
    if (!changedThreadIds || changedThreadIds.size === 0) return undefined;

    const changedThreads = threads.filter((t) => changedThreadIds.has(t.threadId) && !t.resolved);
    const rows = changedThreads.map((t) => {
      const firstComment = firstNonSystemComment(t);
      return {
        shortId: threadIndex.get(t.threadId) ?? '?',
        status: t.resolved ? 'resolved' : 'unresolved',
        location: threadLocation(t),
        summary: cleanSnippet(firstComment?.body ?? '', 80),
      };
    });

    if (rows.length === 0) return undefined;

    return {
      title: isIncrementalCodeReview ? 'Thread Updates Since Last Checkpoint' : 'Changed Threads Since Last Checkpoint',
      intro: isIncrementalCodeReview
        ? 'These threads changed since the last checkpoint. Read them when they affect duplicate checks, scope, or verification.'
        : 'These threads have been updated since the last review checkpoint. Prioritize reviewing them.',
      rows,
    };
  }

  private async renderContextTemplate(view: ContextTemplateView): Promise<string> {
    const thisFile = fileURLToPath(import.meta.url);
    const templatesDir = path.resolve(path.dirname(thisFile), '..', '..', 'templates');
    const templateSource = await fs.readFile(path.join(templatesDir, 'CONTEXT.md.hbs'), 'utf-8');
    const template = Handlebars.compile(templateSource, { noEscape: true });
    return (
      template(view, {
        helpers: {
          inc: (value: number) => value + 1,
        },
      }).trimEnd() + '\n'
    );
  }
  // ─── Diff bundle artifacts ──────────────────────────────

  /**
   * Parse diffs/latest.patch and write:
   * - diffs/files.json (file index and per-file artifact paths)
   * - diffs/anchor-maps/FXXX-Name.ndjson (compact per-file positional anchors)
   * - diffs/patches/by-file/FXXX-Name.patch (per-file unified diffs)
   */
  private async writeDiffBundle(): Promise<void> {
    const patchPath = path.join(this.baseDir, 'diffs', 'latest.patch');
    let patchContent: string;
    try {
      patchContent = await fs.readFile(patchPath, 'utf-8');
    } catch {
      return; // No patch file yet
    }
    const lineMap = parsePatch(patchContent);

    // Recreate derived artifact directories and remove replaced global artifacts
    // so repeated prepare runs cannot leave stale or conflicting inputs.
    const patchesByFileDir = path.join(this.baseDir, 'diffs', 'patches', 'by-file');
    const anchorMapsDir = path.join(this.baseDir, 'diffs', 'anchor-maps');
    await Promise.all([
      fs.rm(patchesByFileDir, { recursive: true, force: true }),
      fs.rm(anchorMapsDir, { recursive: true, force: true }),
      fs.rm(path.join(this.baseDir, 'diffs', 'line-map.ndjson'), { force: true }),
      fs.rm(path.join(this.baseDir, 'diffs', 'change-blocks.json'), { force: true }),
    ]);
    await this.ensureDir(patchesByFileDir);
    await this.ensureDir(anchorMapsDir);

    // Assign file IDs after cleanup so an empty patch still produces a fresh,
    // authoritative files.json with no stale entries.
    const filesWithIds = lineMap.files.map((f, idx) => ({
      ...f,
      fileId: `F${String(idx + 1).padStart(3, '0')}`,
    }));

    // 1. Write files.json
    await this.writeFilesJson(filesWithIds);

    // 2. Write per-file Anchor Maps, including empty maps for files without anchors
    await this.writeAnchorMaps(filesWithIds, anchorMapsDir);

    // 3. Write per-file patch files
    const patchSections = WorkspaceManager.splitPatchByFile(patchContent);
    await this.writePerFilePatchFiles(filesWithIds, patchSections, patchesByFileDir);
  }

  private async writeFilesJson(files: (PatchFileEntry & { fileId: string })[]): Promise<void> {
    const fileIndex = {
      schemaVersion: 2,
      files: files.map((f) => {
        const added = f.lines.filter((l) => l.type === 'added').length;
        const removed = f.lines.filter((l) => l.type === 'removed').length;
        const artifactStem = WorkspaceManager.diffArtifactStem(f);
        return {
          fileId: f.fileId,
          status: f.status,
          binary: f.binary,
          oldExists: f.oldExists,
          newExists: f.newExists,
          oldPath: f.oldPath,
          newPath: f.newPath,
          added,
          removed,
          patchFile: `patches/by-file/${artifactStem}.patch`,
          anchorMapFile: `anchor-maps/${artifactStem}.ndjson`,
        };
      }),
    };
    await this.writeJson(path.join(this.baseDir, 'diffs', 'files.json'), fileIndex);
  }

  private async writeAnchorMaps(files: (PatchFileEntry & { fileId: string })[], anchorMapsDir: string): Promise<void> {
    for (const file of files) {
      const lines = file.lines.map((entry) =>
        JSON.stringify({
          kind: entry.type,
          ...(entry.oldLine !== undefined ? { oldLine: entry.oldLine } : {}),
          ...(entry.newLine !== undefined ? { newLine: entry.newLine } : {}),
          text: entry.text,
        }),
      );
      const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
      const fileName = `${WorkspaceManager.diffArtifactStem(file)}.ndjson`;
      await fs.writeFile(path.join(anchorMapsDir, fileName), content, 'utf-8');
    }
  }

  /**
   * Split a multi-file unified diff string into one section per file.
   * Each section begins with the `diff --git` header for that file.
   */
  static splitPatchByFile(patch: string): string[] {
    const sections: string[] = [];
    const lines = patch.split('\n');
    let start = -1;

    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('diff --git ')) {
        if (start !== -1) {
          sections.push(lines.slice(start, i).join('\n'));
        }
        start = i;
      }
    }

    if (start !== -1) {
      sections.push(lines.slice(start).join('\n'));
    }

    return sections;
  }

  private async writePerFilePatchFiles(
    files: (PatchFileEntry & { fileId: string })[],
    patchSections: string[],
    patchesByFileDir: string,
  ): Promise<void> {
    for (let idx = 0; idx < files.length; idx++) {
      const file = files[idx];
      const fileName = `${WorkspaceManager.diffArtifactStem(file)}.patch`;
      const content = patchSections[idx] ?? '';
      await fs.writeFile(path.join(patchesByFileDir, fileName), content.trimEnd() + '\n', 'utf-8');
    }
  }

  private static diffArtifactStem(file: PatchFileEntry & { fileId: string }): string {
    const shortName = path.posix.basename(file.newPath)?.replace(/\.[^.]+$/, '') ?? file.fileId;
    const safeName = shortName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
    return `${file.fileId}-${safeName}`;
  }

  /**
   * Write read-only JSON schema references for agents authoring outputs.
   */
  private async writeSchemaReferences(): Promise<void> {
    const schemaDir = path.join(this.baseDir, 'schemas');
    await fs.writeFile(
      path.join(schemaDir, 'new-findings.schema.json'),
      JSON.stringify(NEW_FINDINGS_JSON_SCHEMA, null, 2),
      'utf-8',
    );
    await fs.writeFile(
      path.join(schemaDir, 'replies.schema.json'),
      JSON.stringify(REPLIES_JSON_SCHEMA, null, 2),
      'utf-8',
    );
  }

  // ─── Internal helpers ───────────────────────────────────

  /**
   * Remove all files from a prepared thread directory before rewriting.
   */
  private async clearThreadFiles(threadDir: 'threads' | 'resolved-threads'): Promise<void> {
    const threadsDir = path.join(this.baseDir, threadDir);
    try {
      const files = await fs.readdir(threadsDir);
      await Promise.all(files.map((f) => fs.rm(path.join(threadsDir, f), { recursive: true, force: true })));
    } catch {
      // Directory may not exist yet
    }
  }

  // ─── Write helpers ──────────────────────────────────────

  /**
   * Write INSTRUCTIONS.md and instructions/*.md from the package templates directory.
   */
  async writeInstructions(target: ReviewTarget): Promise<void> {
    const thisFile = fileURLToPath(import.meta.url);
    // dist/workspace/workspace-manager.js -> package root -> templates/
    const templatesDir = path.resolve(path.dirname(thisFile), '..', '..', 'templates');
    const templateView = this.buildInstructionTemplateView(target);

    // Copy INSTRUCTIONS.md
    const instructionsSource = path.join(templatesDir, 'INSTRUCTIONS.md');
    const instructionsDest = path.join(this.baseDir, 'INSTRUCTIONS.md');
    await fs.copyFile(instructionsSource, instructionsDest);

    // Copy instructions/*.md and render opt-in instructions/*.md.hbs templates to .md.
    const instructionsSrcDir = path.join(templatesDir, 'instructions');
    const instructionsDestDir = path.join(this.baseDir, 'instructions');
    await this.ensureDir(instructionsDestDir);
    const entries = await fs.readdir(instructionsSrcDir);
    for (const entry of entries) {
      if (entry.endsWith('.md')) {
        await fs.copyFile(path.join(instructionsSrcDir, entry), path.join(instructionsDestDir, entry));
      } else if (entry.endsWith('.md.hbs')) {
        const templateSource = await fs.readFile(path.join(instructionsSrcDir, entry), 'utf-8');
        const template = Handlebars.compile(templateSource, { noEscape: true });
        const rendered = template(templateView).trimEnd() + '\n';
        await fs.writeFile(path.join(instructionsDestDir, entry.slice(0, -'.hbs'.length)), rendered, 'utf-8');
      }
    }
  }

  private buildInstructionTemplateView(target: ReviewTarget): InstructionTemplateView {
    const suggestionSupportsRangeOffsets = target.provider === 'gitlab';
    const usesBitbucketMarkdown = target.provider === 'bitbucket-cloud';
    return {
      suggestionFence: suggestionSupportsRangeOffsets ? 'suggestion:-0+0' : 'suggestion',
      suggestionSupportsRangeOffsets,
      useBitbucketHandoverMarkdown: usesBitbucketMarkdown,
    };
  }

  /**
   * Write .gitignore to exclude the entire bundle dir from version control.
   */
  private async writeGitignore(): Promise<void> {
    await fs.writeFile(path.join(this.baseDir, '.gitignore'), '*\n', 'utf-8');
  }

  /**
   * Write an explicit "no code changes" incremental patch.
   */
  async writeNoCodeChangeIncrementalPatch(): Promise<void> {
    await this.ensureDir(path.join(this.baseDir, 'diffs'));
    await fs.writeFile(
      path.join(this.baseDir, 'diffs', 'incremental.patch'),
      '# No code changes since last review checkpoint.\n',
      'utf-8',
    );
  }

  /**
   * Write an explanatory incremental patch placeholder when history was rewritten.
   */
  async writeUnavailableIncrementalPatch(reason: string): Promise<void> {
    await this.ensureDir(path.join(this.baseDir, 'diffs'));
    await fs.writeFile(path.join(this.baseDir, 'diffs', 'incremental.patch'), `# ${reason}\n`, 'utf-8');
  }

  private async writeThreads(
    threads: ReviewThread[],
    threadIndex: ThreadIndex,
    currentHeadSha: string,
    threadDir: 'threads' | 'resolved-threads' = 'threads',
  ): Promise<void> {
    for (const thread of threads) {
      const prefix = threadIndex.get(thread.threadId);
      if (!prefix) {
        throw new WorkspaceError(`Thread index is missing provider thread ID "${thread.threadId}"`);
      }

      // JSON version — write only the minimal targetRef so agents don't see
      // the full ReviewTarget object (title, description, branches, etc.).
      const threadToWrite = {
        ...thread,
        targetRef: {
          provider: thread.targetRef.provider,
          repository: thread.targetRef.repository,
          targetType: thread.targetRef.targetType,
          targetId: thread.targetRef.targetId,
        },
      };
      delete threadToWrite.threadContext;
      await this.writeJson(path.join(this.baseDir, threadDir, `${prefix}.json`), threadToWrite);

      // Markdown version for human/agent reading
      const md = this.threadToMarkdown(thread, prefix, currentHeadSha);
      await fs.writeFile(path.join(this.baseDir, threadDir, `${prefix}.md`), md, 'utf-8');
    }
  }

  private async writeDiffs(diffs: ReviewDiff[], latestPatchContent?: string): Promise<void> {
    const patchContent = latestPatchContent ?? diffs.map((d) => WorkspaceManager.diffToGitPatch(d)).join('\n');
    await fs.writeFile(path.join(this.baseDir, 'diffs', 'latest.patch'), patchContent, 'utf-8');
  }

  async writeIncrementalDiff(diffs: ReviewDiff[]): Promise<void> {
    await this.ensureDir(path.join(this.baseDir, 'diffs'));
    const patchContent = diffs.map((d) => WorkspaceManager.diffToGitPatch(d)).join('\n');
    await fs.writeFile(path.join(this.baseDir, 'diffs', 'incremental.patch'), patchContent, 'utf-8');
  }

  /**
   * Build a git-compatible patch text for a single diff, including new/deleted/renamed
   * metadata lines and a Binary files marker for binary new/deleted files.
   */
  static diffToGitPatch(d: ReviewDiff): string {
    let header = `diff --git a/${d.oldPath} b/${d.newPath}`;
    if (d.newFile) {
      header += '\nnew file mode 100644';
    } else if (d.deletedFile) {
      header += '\ndeleted file mode 100644';
    }
    if (d.renamedFile) {
      header += `\nrename from ${d.oldPath}\nrename to ${d.newPath}`;
    }
    const diffContent = d.diff ?? '';
    // For binary new/deleted files the diff field is empty; emit a Binary files
    // marker so the patch parser can detect status and binary flag correctly.
    if (!diffContent.trim() && (d.newFile || d.deletedFile)) {
      const oldRef = d.newFile ? '/dev/null' : `a/${d.oldPath}`;
      const newRef = d.deletedFile ? '/dev/null' : `b/${d.newPath}`;
      header += `\nBinary files ${oldRef} and ${newRef} differ`;
    }
    return `${header}\n${diffContent}`;
  }

  /**
   * Write an incremental diff using git diff between two commit SHAs.
   */
  async writeIncrementalDiffFromGit(git: GitHelper, fromSha: string, toSha: string): Promise<void> {
    await this.ensureDir(path.join(this.baseDir, 'diffs'));
    const diffOutput = await git.diff(fromSha, toSha);
    await fs.writeFile(path.join(this.baseDir, 'diffs', 'incremental.patch'), diffOutput, 'utf-8');
  }

  private threadToMarkdown(thread: ReviewThread, prefix: string, currentHeadSha: string): string {
    const lines: string[] = [];
    lines.push(`# ${prefix}: Thread ${thread.threadId}`);
    lines.push('');
    lines.push(`- **Status**: ${thread.resolved ? 'Resolved' : 'Unresolved'}`);
    if (thread.outdated !== undefined) lines.push(`- **Outdated**: ${thread.outdated}`);
    if (thread.position) {
      lines.push(`- **File**: \`${thread.position.filePath}\``);
      const positionLabel = formatDiffPositionLabel(thread.position);
      if (positionLabel) lines.push(`- **Position**: ${positionLabel}`);
      if (thread.position.headSha) lines.push(`- **Thread revision**: \`${thread.position.headSha}\``);
    }
    lines.push('');

    if (thread.outdated) {
      lines.push(
        '> Warning: The provider marks this thread as outdated because newer changes affected its diff anchor. Verify against the current code before deciding whether it is still actionable.',
      );
      lines.push('');
    }

    if (thread.position?.headSha && !sameCommitSha(thread.position.headSha, currentHeadSha)) {
      lines.push('> ⚠️ This thread was created on an older revision.');
      lines.push(`> Thread revision: \`${thread.position.headSha}\` | Current: \`${currentHeadSha}\``);
      lines.push(
        '> Inspect the current source or `diffs/latest.patch` when deciding whether the thread is still actionable.',
      );
      lines.push('');
    }

    if (thread.position && (thread.position.oldLine != null || thread.position.newLine != null)) {
      lines.push('## Thread Context');
      lines.push('');
      const contextPatch = thread.threadContext?.patch;
      const diffSnippet = contextPatch ? extractDiffContext(thread.position, parsePatch(contextPatch)) : null;
      if (diffSnippet) {
        lines.push('```diff');
        lines.push(diffSnippet);
        lines.push('```');
      } else {
        const reason =
          thread.threadContext?.unavailableReason ??
          (contextPatch
            ? 'The historical diff does not contain the recorded position.'
            : 'No publication-era diff was available.');
        lines.push(`> ⚠️ Thread Context unavailable: ${reason}`);
      }
      lines.push('');
    }

    lines.push('## Comments');
    lines.push('');
    for (const comment of canonicalThreadComments(thread)) {
      if (comment.system) {
        // System events (e.g. "changed this line in version 5", "added commits")
        // These often indicate the MR author pushed changes that may address feedback.
        lines.push('> ℹ️ **System event** — ' + comment.createdAt);
        lines.push('>');
        for (const bodyLine of comment.body.split('\n')) {
          lines.push(`> ${comment.author} ${bodyLine}`);
        }
        lines.push('>');
        lines.push(
          '> *This is informational context only. It may mean the author addressed the thread, but it does not require a reply. Use the current source code when deciding whether the thread is still actionable.*',
        );
        lines.push('');
      } else {
        lines.push(`### ${comment.author} (${comment.origin}) — ${comment.createdAt}`);
        lines.push('');
        lines.push(comment.body);
        lines.push('');
      }
      lines.push('---');
      lines.push('');
    }
    return lines.join('\n');
  }

  private async ensureDir(dir: string): Promise<void> {
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (err) {
      throw new WorkspaceError(
        `Failed to create directory ${dir}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async writeJson(filePath: string, data: unknown): Promise<void> {
    await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf-8');
  }
}

// ─── JSON Schemas for output files ────────────────────────

const GENERATION_JSON_SCHEMA = {
  type: 'object',
  required: ['model'],
  properties: {
    model: {
      type: 'string',
      minLength: 1,
      maxLength: 80,
      pattern: '^(?=.*\\S)[^\\r\\n]+$',
      description: 'Exact runtime model name, when exposed to the agent. Never guess or infer this value.',
    },
  },
  additionalProperties: false,
};

const NEW_FINDINGS_JSON_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'new-findings',
  description: 'Array of review findings to publish as provider diff threads.',
  type: 'array',
  items: {
    type: 'object',
    required: ['oldPath', 'newPath', 'body', 'severity', 'category'],
    properties: {
      oldPath: { type: 'string', minLength: 1, description: 'Path in the old (base) version of the diff.' },
      newPath: { type: 'string', minLength: 1, description: 'Path in the new (head) version of the diff.' },
      oldLine: { type: 'integer', minimum: 1, description: 'Line number in the old file (for removed/context lines).' },
      newLine: { type: 'integer', minimum: 1, description: 'Line number in the new file (for added/context lines).' },
      oldStartLine: {
        type: 'integer',
        minimum: 1,
        description: 'Inclusive old-file start line for a multi-line finding; must identify an Anchor Map record.',
      },
      newStartLine: {
        type: 'integer',
        minimum: 1,
        description: 'Inclusive new-file start line for a multi-line finding; must identify an Anchor Map record.',
      },
      body: { type: 'string', minLength: 1, description: 'Review comment body (markdown).' },
      severity: { type: 'string', enum: ['blocker', 'high', 'medium', 'low', 'nit'] },
      category: {
        type: 'string',
        minLength: 1,
        description:
          'Finding category tag. Prefer: security, correctness, reliability, compatibility, observability, performance, testing, architecture, style, documentation, naming, error-handling, general.',
      },
      generation: GENERATION_JSON_SCHEMA,
    },
    anyOf: [{ required: ['oldLine'] }, { required: ['newLine'] }],
    allOf: [
      { if: { required: ['oldStartLine'] }, then: { required: ['oldLine'] } },
      { if: { required: ['newStartLine'] }, then: { required: ['newLine'] } },
    ],
    additionalProperties: false,
  },
};

const REPLIES_JSON_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'replies',
  description: 'Array of replies to existing MR/PR threads.',
  type: 'array',
  items: {
    type: 'object',
    required: ['threadId', 'body', 'resolve'],
    properties: {
      threadId: { type: 'string', minLength: 1, pattern: '^T-\\d{3,}$', description: 'T-NNN short ID of the thread.' },
      body: { type: 'string', minLength: 1, description: 'Reply body (markdown).' },
      resolve: { type: 'boolean', description: 'Whether to resolve the thread after replying.' },
      disposition: {
        type: 'string',
        enum: ['already_fixed', 'explain', 'suggest_fix', 'disagree', 'escalate'],
        description: 'Internal disposition tag (not published to the provider).',
      },
      generation: GENERATION_JSON_SCHEMA,
    },
    additionalProperties: false,
  },
};
