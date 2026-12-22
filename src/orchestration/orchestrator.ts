import type { CheckoutBranchTarget, CheckoutFallbackRef, ReviewProvider } from '../providers/provider.js';
import { sameCommitSha } from '../core/commits.js';
import type {
  ReviewTarget,
  ReviewTargetRef,
  ReviewDiff,
  WorkspaceBundle,
  BundleState,
  BundleLocal,
  NewFinding,
  PrepareSummary,
  RemoteCheckpoint,
  BundleComparison,
  ReviewCommit,
  PublishAttribution,
  ReviewThread,
  ReviewVersion,
} from '../core/types.js';
import { formatTargetKind } from '../core/display.js';
import { formatTargetDisplayId } from '../providers/display.js';
import { WorkspaceManager } from '../workspace/workspace-manager.js';
import { GitHelper } from '../workspace/git-helper.js';
import { parsePatch } from '../workspace/patch-parser.js';
import { extractDiffContext } from '../workspace/diff-context.js';
import {
  computeAggregateThreadsDigest,
  computeContentHash,
  computeThreadDigest,
  computeThreadDigestMap,
} from '../workspace/thread-digest.js';
import { activeReviewThreads, filterReviewThreads, findBundleThread } from '../workspace/thread-utils.js';
import { extractMarkedSummary } from '../workspace/description-summary.js';
import {
  buildCheckpointState,
  parseDescriptionState,
  patchDescriptionWithState,
  sanitizeDescriptionForAgent,
} from '../workspace/checkpoint.js';
import { ReviewAssistError } from '../core/errors.js';
import { renderPublishAttributionFooter } from '../providers/comment-attribution.js';
import { generationPublishAttribution } from './comment-attribution.js';

export interface OrchestratorOptions {
  provider: ReviewProvider;
  workingDir: string;
}

function matchesTarget(bundle: BundleState, ref: ReviewTargetRef): boolean {
  const { target } = bundle;
  return (
    target.provider === ref.provider &&
    target.repository === ref.repository &&
    target.type === ref.targetType &&
    target.id === ref.targetId
  );
}

export type PrepareProgress = (message: string) => void;

export interface PrepareOptions {
  fresh?: boolean;
  discardOutputs?: boolean;
  preservePendingOutputs?: boolean;
  onProgress?: PrepareProgress;
}

export interface PrepareResult {
  bundle: WorkspaceBundle;
  bundleState: BundleState;
  contextPath: string;
  mode: 'fresh' | 'refresh' | 'target_changed';
  targetCodeChanged: boolean | null;
  threadsChanged: boolean | null;
  descriptionChanged: boolean | null;
  hasCheckpoint: boolean;
  prunedReplies: number;
  publishedActionCount: number;
}

export interface CheckoutResult {
  branch: string;
  target: ReviewTarget;
  clonedTo?: string;
}

/**
 * Central orchestrator that coordinates provider and workspace into coherent review workflows.
 */
export class ReviewOrchestrator {
  private readonly provider: ReviewProvider;
  readonly workspace: WorkspaceManager;
  private readonly git: GitHelper;

  static readonly COMMENT_MARKER = '<!-- revpack -->';

  constructor(options: OrchestratorOptions) {
    this.provider = options.provider;
    this.workspace = new WorkspaceManager(options.workingDir);
    this.git = new GitHelper(options.workingDir);
  }

  // ─── High-level workflows ──────────────────────────────

  /**
   * Prepare: the primary workflow.
   * Fetches MR data, generates/refreshes the .revpack/ bundle.
   * Does NOT perform a review or create findings.
   */
  async prepare(ref?: string, defaultRepo?: string, options?: PrepareOptions): Promise<PrepareResult> {
    const existingBundle = await this.workspace.loadBundleState();
    const progress = options?.onProgress;

    if (options?.fresh) {
      await this.workspace.removeBundle({ discardOutputs: options.discardOutputs });
    } else if (options?.discardOutputs) {
      await this.workspace.discardOutputs();
    }

    const targetRef = await this.resolveRef(ref, defaultRepo);

    // Determine prepare mode
    let mode: PrepareSummary['mode'] = 'fresh';
    const previousBundle =
      !options?.fresh && existingBundle?.target.provider === this.provider.providerType ? existingBundle : null;
    if (previousBundle) mode = matchesTarget(previousBundle, targetRef) ? 'refresh' : 'target_changed';
    if (existingBundle && !options?.fresh && mode !== 'refresh' && (await this.workspace.hasPendingReplies())) {
      throw new Error(
        'Cannot switch review targets with pending replies. Save or publish the current replies first, or use --discard-outputs to clear all drafts.',
      );
    }

    const [[target, rawThreads, versions], tasks] = await Promise.all([
      this.loadReviewSnapshot(targetRef),
      this.provider.listTasks?.(targetRef).catch(() => {
        progress?.('Could not load review tasks. Continuing without task context.');
        return null;
      }),
    ]);

    // ─── Fetch remote checkpoint from MR/PR description body ──
    let remoteCheckpoint: RemoteCheckpoint | null = null;

    try {
      const descState = parseDescriptionState(target.description ?? '');
      if (descState) {
        remoteCheckpoint = {
          source: 'description_body',
          headSha: descState.checkpoint.headSha,
          baseSha: descState.checkpoint.baseSha,
          startSha: descState.checkpoint.startSha,
          providerVersionId: descState.checkpoint.providerVersionId,
          threadsDigest: descState.checkpoint.threadsDigest,
          descriptionDigest: descState.checkpoint.descriptionDigest ?? null,
          threadDigests: descState.checkpoint.threadDigests ?? {},
          createdAt: descState.checkpoint.createdAt,
        };
      }
    } catch (err) {
      // parseDescriptionState throws on duplicate blocks — surface to user
      if (err instanceof Error && err.message.includes('multiple revpack state blocks')) {
        throw err;
      }
      // Malformed state — treat as no checkpoint
    }

    // ─── Source consistency check ─────────────────────────
    // Must verify local checkout matches MR/PR head BEFORE writing anything.
    const mrHeadSha = target.diffRefs.headSha;
    let localHeadSha: string;
    let localBranch: string;
    let localRepoRoot: string;

    try {
      [localHeadSha, localBranch, localRepoRoot] = await Promise.all([
        this.git.headSha(),
        this.git.currentBranch(),
        this.git.repositoryRoot(),
      ]);
    } catch {
      throw new Error(
        'Cannot prepare: not inside a git repository.\n' +
          'Run `revpack checkout` first to clone or switch to the MR source branch.',
      );
    }

    // Check branch matches MR source branch, except for provider fallback branches
    // that checkout creates when the original source branch is no longer fetchable.
    if (!this.isAllowedCheckoutBranch(target, localBranch)) {
      const targetKind = formatTargetKind(target);
      const targetDisplayId = formatTargetDisplayId(target);
      throw new Error(
        `Cannot prepare because the current branch does not match the ${targetKind} source branch.\n\n` +
          `${targetKind} source branch: ${target.sourceBranch}\n` +
          `Current branch:   ${localBranch}\n\n` +
          `Run:\n\n` +
          `  revpack checkout ${targetDisplayId}\n` +
          `  revpack prepare`,
      );
    }

    // Check local HEAD matches MR/PR head
    const localHeadMatchesTarget = sameCommitSha(localHeadSha, mrHeadSha);
    if (!localHeadMatchesTarget) {
      const isAncestor = await this.git.isAncestor(mrHeadSha).catch(() => false);
      if (isAncestor) {
        // Local is ahead of MR head
        throw new Error(
          `Cannot prepare an agent-ready bundle because the local checkout is ahead of the ${formatTargetKind(target)} head.\n\n` +
            `${formatTargetKind(target)} head:     ${mrHeadSha}\n` +
            `Local HEAD:  ${localHeadSha}\n\n` +
            `Push your commits or reset/switch to the ${formatTargetKind(target)} head, then run:\n` +
            `  revpack prepare`,
        );
      } else {
        // Local is behind MR head
        throw new Error(
          `Cannot prepare an agent-ready bundle because the local checkout is behind the ${formatTargetKind(target)} head.\n\n` +
            `${formatTargetKind(target)} head:     ${mrHeadSha}\n` +
            `Local HEAD:  ${localHeadSha}\n\n` +
            `Run:\n\n` +
            `  git pull\n` +
            `  revpack prepare`,
        );
      }
    }

    // ─── Source consistency verified — proceed with writes ─

    const latestPatchContent = await this.generateReviewPatchFromGit(target, progress);
    const allThreads = await this.resolveThreadContexts(target, filterReviewThreads(rawThreads), latestPatchContent);

    const threadIndex = WorkspaceManager.buildThreadIndex(
      allThreads,
      mode === 'refresh' ? previousBundle?.threads : undefined,
    );

    // Keep active threads in the normal worklist and resolved review threads as addressable context.
    const activeThreads = activeReviewThreads(allThreads);
    const resolvedThreads = allThreads.filter((thread) => thread.resolvable && thread.resolved);

    let commits: ReviewCommit[];
    try {
      commits = await this.git.listReviewCommits(target.diffRefs.baseSha, target.diffRefs.headSha);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw this.localPatchFailure(target.diffRefs.baseSha, target.diffRefs.headSha, message);
    }
    const bundleDiffs = this.reviewDiffsFromPatch(latestPatchContent);

    const bundle = await this.workspace.createBundle(target, activeThreads, bundleDiffs, versions, threadIndex, {
      latestPatchContent,
      resolvedThreads,
      commits,
      tasks: tasks ?? [],
    });

    // Compute prepare summary — compare against remote checkpoint
    const latestVersionId = versions.length > 0 ? versions[0].versionId : undefined;
    const currentThreadsDigest = computeAggregateThreadsDigest(allThreads);
    const currentDescriptionDigest = computeContentHash(sanitizeDescriptionForAgent(target.description ?? ''));

    // Compare against checkpoint (not previous local prepare)
    const targetCodeChanged = remoteCheckpoint ? !sameCommitSha(remoteCheckpoint.headSha, mrHeadSha) : null;

    const threadsChanged = remoteCheckpoint?.threadsDigest
      ? remoteCheckpoint.threadsDigest !== currentThreadsDigest
      : null;

    const descriptionChanged = remoteCheckpoint?.descriptionDigest
      ? remoteCheckpoint.descriptionDigest !== currentDescriptionDigest
      : null;

    const comparison: BundleComparison = {
      targetCodeChangedSinceCheckpoint: targetCodeChanged,
      threadsChangedSinceCheckpoint: threadsChanged,
      descriptionChangedSinceCheckpoint: descriptionChanged,
    };

    const prepareSummary: PrepareSummary = {
      mode,
      checkpoint: remoteCheckpoint,
      current: {
        providerVersionId: latestVersionId,
        targetHeadSha: mrHeadSha,
        localHeadSha,
        threadsDigest: currentThreadsDigest,
        descriptionDigest: currentDescriptionDigest,
      },
      comparison,
    };

    // Build local metadata
    const localMetadata: BundleLocal = {
      repositoryRoot: localRepoRoot,
      branch: localBranch,
      headSha: localHeadSha,
      matchesTargetSourceBranch: localBranch === target.sourceBranch,
      matchesTargetHead: localHeadMatchesTarget,
      checkedAt: new Date().toISOString(),
    };

    // Incremental diff relative to checkpoint head (not previous prepare)
    if (targetCodeChanged && remoteCheckpoint) {
      try {
        await this.ensureCommitsAvailableForDiff(target, remoteCheckpoint.headSha, mrHeadSha, progress);
        if (await this.git.isAncestor(remoteCheckpoint.headSha)) {
          await this.workspace.writeIncrementalDiffFromGit(this.git, remoteCheckpoint.headSha, mrHeadSha);
        } else {
          await this.workspace.writeUnavailableIncrementalPatch(
            'Incremental diff unavailable: previous review checkpoint is not an ancestor of current HEAD.',
          );
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw this.localPatchFailure(remoteCheckpoint.headSha, mrHeadSha, message);
      }
    } else if (remoteCheckpoint && !targetCodeChanged) {
      await this.workspace.writeNoCodeChangeIncrementalPatch();
    }

    // Prune stale replies
    let prunedReplies = 0;
    if (previousBundle && !options?.preservePendingOutputs) {
      const knownThreadIds = new Set(allThreads.map((t) => t.threadId));
      prunedReplies = await this.workspace.pruneStaleReplies(knownThreadIds, threadIndex);
    }

    // Carry over published actions and output state from previous bundle
    const previousActions = previousBundle ? previousBundle.publishedActions : [];
    const previousOutputs = previousBundle ? previousBundle.outputs : undefined;

    // Compute per-thread changes since the last checkpoint.
    // The baseline comes directly from the remote checkpoint's per-thread digests.
    // If no checkpoint exists, we snapshot the current state (no changes detectable).
    let changedThreadIds: Set<string> | undefined;

    const checkpointDigests: Record<string, string> =
      remoteCheckpoint && Object.keys(remoteCheckpoint.threadDigests).length > 0
        ? remoteCheckpoint.threadDigests
        : computeThreadDigestMap(allThreads);

    if (threadsChanged) {
      changedThreadIds = new Set<string>();
      for (const t of allThreads) {
        const currentDigest = computeThreadDigest(t);
        const baseDigest = checkpointDigests[t.threadId];
        if (!baseDigest || baseDigest !== currentDigest) {
          changedThreadIds.add(t.threadId);
        }
      }
    }

    const contextFiles = { hasCommitList: commits.length > 0, hasTaskList: Boolean(tasks?.length) };
    // Write CONTEXT.md
    const contextPath = await this.workspace.writeContext(target, activeThreads, bundleDiffs, threadIndex, {
      prepareSummary,
      publishedActions: previousActions,
      changedThreadIds,
      allThreads,
      ...contextFiles,
      tasksUnavailable: tasks === null,
    });

    // Build and save bundle.json
    const bundleState = this.workspace.buildBundleState(
      target,
      allThreads,
      versions,
      threadIndex,
      prepareSummary,
      localMetadata,
      previousActions,
      previousOutputs,
      allThreads,
      contextFiles,
    );
    await this.workspace.saveBundleState(bundleState);

    // Prefill outputs from the last published remote content
    // so agents can see and update existing content in incremental mode.
    // Must happen AFTER saveBundleState so the hash update persists.
    const publishedSummary = extractMarkedSummary(target.description ?? '');
    if (publishedSummary) {
      await this.workspace.prefillOutputIfEmpty('summary.md', publishedSummary);
    }
    // note.md is never prefilled — it is the current publish body only

    return {
      bundle,
      bundleState,
      contextPath,
      mode,
      targetCodeChanged,
      threadsChanged,
      descriptionChanged,
      hasCheckpoint: remoteCheckpoint !== null,
      prunedReplies,
      publishedActionCount: previousActions.length,
    };
  }

  /**
   * Open: resolve ref, fetch snapshot.
   */
  async open(ref?: string, defaultRepo?: string): Promise<ReviewTarget> {
    const targetRef = await this.resolveRef(ref, defaultRepo);
    return this.provider.getTargetSnapshot(targetRef);
  }

  /** Recheck selected discussions even when the code head has not moved. */
  async changedReplyThreads(bundle: BundleState, refs: string[]): Promise<string[]> {
    const items = refs.map((ref) => {
      const item = findBundleThread(bundle, ref);
      if (!item) {
        throw new Error(
          'A selected reply has no matching thread in this bundle. Deselect it or run `revpack prepare` to reconcile drafts.',
        );
      }
      return item;
    });
    const targetRef = await this.resolveRef(undefined, bundle.target.repository);
    if (!matchesTarget(bundle, targetRef)) {
      throw new Error('The active review target changed. Restart Guided Publish.');
    }
    const current = new Map((await this.provider.listAllThreads(targetRef)).map((thread) => [thread.threadId, thread]));
    const changed = new Set<string>();
    for (const item of items) {
      const thread = current.get(item.providerThreadId);
      if (!thread || computeThreadDigest(thread) !== item.digest) changed.add(item.shortId);
    }
    return [...changed];
  }

  /**
   * Check if the current git branch matches the active bundle's target.
   * Returns null if no bundle or no git info available.
   */
  async checkBranchMismatch(): Promise<{ currentBranch: string; expectedBranch: string; targetId: string } | null> {
    const bundleState = await this.workspace.loadBundleState();
    if (!bundleState) return null;
    try {
      const currentBranch = await this.git.currentBranch();
      if (!currentBranch || currentBranch === 'HEAD') return null;
      if (!this.isAllowedCheckoutBranch(bundleState.target, currentBranch)) {
        return {
          currentBranch,
          expectedBranch: bundleState.target.sourceBranch,
          targetId: bundleState.target.id,
        };
      }
    } catch {
      // Can't check — not a git repo or API error
    }
    return null;
  }

  /**
   * Checkout: fetch the MR source branch and switch to it.
   * If we're not inside a git repo, performs a shallow clone instead.
   */
  async checkout(ref: string, defaultRepo?: string): Promise<CheckoutResult> {
    const targetRef = await this.resolveRef(ref, defaultRepo);
    const target = await this.provider.getTargetSnapshot(targetRef);

    const inRepo = await this.git.isGitRepo();

    // Some providers (GitHub) expose a permanent refspec for each PR that works even
    // after the source branch is deleted from the contributor's fork.
    const sourceRefspec = this.provider.getSourceRefspec?.(targetRef);
    const checkoutFallback = this.provider.getCheckoutFallbackRef?.(targetRef) ?? null;

    if (!inRepo) {
      // No git repo — shallow clone into a sub-directory, similar to `git clone`.
      const baseCloneUrl = this.provider.getCloneUrl(targetRef.repository);
      let clonedDir: string;
      let checkedOutBranch = target.sourceBranch;

      if (sourceRefspec) {
        // Refspec-based clone: fetch via the permanent PR ref from the base repo.
        // Reliable even when the source branch has been deleted from the contributor's fork.
        clonedDir = await GitHelper.cloneAndCheckoutRef(baseCloneUrl, sourceRefspec, target.sourceBranch, this.git.cwd);
      } else {
        // Fallback: clone from fork (if fork PR) or base repo using the branch name.
        const checkoutRepo = target.headRepository ?? targetRef.repository;
        const cloneUrl = this.provider.getCloneUrl(checkoutRepo);
        try {
          clonedDir = await GitHelper.clone(cloneUrl, target.sourceBranch, this.git.cwd);
        } catch (sourceError) {
          if (!checkoutFallback) {
            throw this.sourceBranchCheckoutError(target, sourceError);
          }

          try {
            clonedDir = await GitHelper.cloneAndCheckoutRef(
              baseCloneUrl,
              checkoutFallback.remoteRef,
              checkoutFallback.localBranch,
              this.git.cwd,
            );
            checkedOutBranch = checkoutFallback.localBranch;
          } catch (fallbackError) {
            throw this.checkoutFallbackError(target, sourceError, fallbackError);
          }
        }
      }

      return { branch: checkedOutBranch, target, clonedTo: clonedDir };
    }

    // Checkout prepares a fresh bundle. Refuse before switching away from pending work.
    await this.workspace.assertNoPendingOutputs();

    // Existing repo — fetch the source branch.
    let checkedOutBranch = target.sourceBranch;
    if (sourceRefspec) {
      // Fetch the PR ref from origin and create a local branch for it.
      // This works for both same-repo and fork PRs, even after branch deletion.
      await this.git.fetchRef('origin', sourceRefspec, target.sourceBranch);
    } else if (target.headRepository) {
      // No permanent refspec support — fetch directly from the fork URL.
      const forkCloneUrl = this.provider.getCloneUrl(target.headRepository);
      try {
        await this.git.fetchBranchFromUrl(forkCloneUrl, target.sourceBranch);
      } catch (sourceError) {
        checkedOutBranch = await this.fetchCheckoutFallback(target, checkoutFallback, sourceError);
      }
    } else {
      try {
        await this.git.fetchBranch(target.sourceBranch);
      } catch (sourceError) {
        checkedOutBranch = await this.fetchCheckoutFallback(target, checkoutFallback, sourceError);
      }
    }

    try {
      // Let Git decide whether switching is safe.
      //
      // This allows harmless local state, such as unrelated untracked files,
      // while still refusing switches that would overwrite local changes.
      await this.git.switchBranch(checkedOutBranch);
    } catch (error) {
      throw new Error(
        [
          `Could not switch to branch '${checkedOutBranch}'.`,
          '',
          `Original error: ${error instanceof Error ? error.message : String(error)}`,
        ].join('\n'),
        { cause: error },
      );
    }

    return { branch: checkedOutBranch, target };
  }

  // ─── Write operations (guarded) ─────────────────────────

  async publishReply(
    ref: string | undefined,
    threadId: string | undefined,
    body: string | undefined,
    attribution: PublishAttribution,
    defaultRepo?: string,
  ): Promise<void> {
    const targetRef = await this.resolveRef(ref, defaultRepo);
    if (!threadId) throw new Error('threadId is required');
    if (!body) throw new Error('reply body is required');
    const resolvedId = await this.workspace.resolveThreadRef(threadId);
    await this.provider.postReply(targetRef, resolvedId, this.wrapManagedComment(body, attribution));
  }

  async resolveThread(ref?: string, threadId?: string, defaultRepo?: string): Promise<void> {
    const targetRef = await this.resolveRef(ref, defaultRepo);
    if (!threadId) throw new Error('threadId is required');
    const resolvedId = await this.workspace.resolveThreadRef(threadId);
    await this.provider.resolveThread(targetRef, resolvedId);
  }

  async updateDescription(ref?: string, body?: string, defaultRepo?: string): Promise<void> {
    const targetRef = await this.resolveRef(ref, defaultRepo);
    if (!body) throw new Error('description body is required');
    await this.provider.updateDescription(targetRef, body);
  }

  /**
   * Publish a new finding as a discussion thread on the MR/PR.
   * Returns the created thread ID.
   */
  async publishFinding(finding: NewFinding, defaultRepo?: string): Promise<string> {
    const targetRef = await this.resolveRef(undefined, defaultRepo);
    return this.provider.createThread(
      targetRef,
      this.wrapManagedComment(finding.body, generationPublishAttribution(finding.generation)),
      {
        oldPath: finding.oldPath,
        newPath: finding.newPath,
        newLine: finding.newLine,
        oldLine: finding.oldLine,
        newStartLine: finding.newStartLine,
        oldStartLine: finding.oldStartLine,
      },
    );
  }

  /** Resolve a T-NNN shorthand to the full thread SHA. */
  async resolveThreadRef(ref: string): Promise<string> {
    return this.workspace.resolveThreadRef(ref);
  }

  /**
   * Publish a review note as a visible comment/note.
   */
  async publishReview(visibleContent: string, defaultRepo?: string): Promise<{ created: boolean; noteId?: string }> {
    if (visibleContent.trim()) {
      const targetRef = await this.resolveRef(undefined, defaultRepo);
      const markedBody = this.wrapReviewNote(visibleContent.trim());
      const noteId = await this.provider.createNote(targetRef, markedBody);
      return { created: true, noteId };
    }

    return { created: false };
  }

  /**
   * Publish review as part of a GitHub PR review batch (with findings as inline comments).
   */
  async publishReviewBatch(
    findings: NewFinding[],
    reviewBody: string,
    defaultRepo?: string,
  ): Promise<{ created: boolean; noteId?: string }> {
    // Build provider comment objects — marker + footer added here, same as publishFinding
    const comments = findings.map((f) => {
      const side: 'LEFT' | 'RIGHT' = f.oldLine != null && f.newLine == null ? 'LEFT' : 'RIGHT';
      return {
        body: this.wrapManagedComment(f.body, generationPublishAttribution(f.generation)),
        path: side === 'LEFT' ? f.oldPath : f.newPath,
        line: side === 'LEFT' ? f.oldLine : f.newLine,
        side,
        ...(side === 'LEFT' && f.oldStartLine != null ? { startLine: f.oldStartLine, startSide: side } : {}),
        ...(side === 'RIGHT' && f.newStartLine != null ? { startLine: f.newStartLine, startSide: side } : {}),
      };
    });

    // Submit the PR review batch
    if (this.provider.submitReview) {
      const targetRef = await this.resolveRef(undefined, defaultRepo);
      const body = reviewBody.trim() ? this.wrapReviewNote(reviewBody.trim()) : '';
      await this.provider.submitReview(targetRef, comments, body, 'COMMENT');
    }

    return { created: findings.length > 0 || !!reviewBody.trim() };
  }

  /**
   * Snapshot current MR/PR state and write the checkpoint into the description body.
   */
  async publishCheckpoint(defaultRepo?: string): Promise<void> {
    const bundle = await this.workspace.loadBundleState();
    const targetRef = await this.resolveRef(undefined, defaultRepo);
    if (!bundle?.target.diffRefs.headSha || !matchesTarget(bundle, targetRef)) {
      throw new Error('Run `revpack prepare` for the current review target before recording a checkpoint.');
    }

    const [target, rawThreads, versions] = await this.loadReviewSnapshot(targetRef);
    if (!sameCommitSha(bundle.target.diffRefs.headSha, target.diffRefs.headSha)) {
      throw new Error(
        'The review target changed. Checkpoint skipped. Run `revpack prepare` and review the new commits.',
      );
    }

    const allThreads = filterReviewThreads(rawThreads);
    const currentThreadsDigest = computeAggregateThreadsDigest(allThreads);
    const currentDescriptionDigest = computeContentHash(sanitizeDescriptionForAgent(target.description ?? ''));
    const threadDigests = computeThreadDigestMap(allThreads);

    const latestVersionId = versions.length > 0 ? versions[0].versionId : undefined;

    const checkpointState = buildCheckpointState(
      targetRef,
      target.diffRefs.headSha,
      target.diffRefs.baseSha,
      target.diffRefs.startSha,
      currentThreadsDigest,
      latestVersionId,
      currentDescriptionDigest,
      threadDigests,
    );

    const patchedDescription = patchDescriptionWithState(target.description ?? '', checkpointState);
    await this.provider.updateDescription(targetRef, patchedDescription);
  }

  // ─── Helpers ────────────────────────────────────────────

  private async loadReviewSnapshot(
    targetRef: ReviewTargetRef,
  ): Promise<[ReviewTarget, ReviewThread[], ReviewVersion[]]> {
    if (this.provider.providerType === 'local') {
      const target = await this.provider.getTargetSnapshot(targetRef);
      const threads = await this.provider.listAllThreads(targetRef);
      const versions = await this.provider.getDiffVersions(targetRef);
      return [target, threads, versions];
    }

    const snapshot = this.provider.getTargetSnapshot(targetRef);
    return Promise.all([
      snapshot,
      this.provider.listAllThreads(targetRef),
      this.provider.getDiffVersions(targetRef, snapshot),
    ]);
  }

  private async resolveRef(ref?: string, defaultRepo?: string): Promise<ReviewTargetRef> {
    // 1. Explicit ref
    if (ref) {
      const targetRef = this.provider.resolveTarget(ref);
      if (!targetRef.repository && defaultRepo) {
        targetRef.repository = defaultRepo;
      }
      if (!targetRef.repository && this.provider.providerType !== 'local') {
        targetRef.repository = await this.git.deriveRepoSlug();
      }
      return targetRef;
    }

    // 2. Local provider auto-detects the current branch/base without a repository slug.
    if (this.provider.providerType === 'local') {
      const branch = await this.git.currentBranch();
      if (branch && branch !== 'HEAD') {
        const targets = await this.provider.findTargetByBranch('', branch);
        if (targets.length === 1) return targets[0];
      }
    }

    // 3. Existing bundle.json
    const bundleState = await this.workspace.loadBundleState();
    if (bundleState) {
      const bundleTargetDisplayId = formatTargetDisplayId({
        provider: bundleState.target.provider,
        targetType: bundleState.target.type,
        targetId: bundleState.target.id,
      });
      const bundleTargetKind = formatTargetKind({ targetType: bundleState.target.type });
      // If we can determine the current branch, check it matches
      try {
        const currentBranch = await this.git.currentBranch();
        if (currentBranch && !this.isAllowedCheckoutBranch(bundleState.target, currentBranch)) {
          throw new Error(
            `Branch mismatch: current branch "${currentBranch}" does not match ` +
              `the bundle's ${bundleTargetKind} source branch "${bundleState.target.sourceBranch}" (${bundleTargetDisplayId}).\n` +
              `Run \`revpack clean\` to remove the stale bundle, or switch to "${bundleState.target.sourceBranch}".`,
          );
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('Branch mismatch')) throw err;
      }
      return {
        provider: bundleState.target.provider,
        repository: bundleState.target.repository,
        targetType: bundleState.target.type,
        targetId: bundleState.target.id,
      };
    }

    // 4. Auto-detect MR from current git branch
    let repo = defaultRepo;
    if (!repo && this.provider.providerType !== 'local') {
      try {
        repo = await this.git.deriveRepoSlug();
      } catch {
        /* not a git repo */
      }
    }
    if (repo) {
      try {
        const branch = await this.git.currentBranch();
        if (branch && branch !== 'HEAD') {
          const targets = await this.provider.findTargetByBranch(repo, branch);
          if (targets.length === 1) {
            return targets[0];
          }
          if (targets.length > 1) {
            const ids = targets.map((t) => formatTargetDisplayId(t)).join(', ');
            const targetKind = formatTargetKind(targets[0]);
            throw new Error(
              `Multiple open ${targetKind}s found for branch "${branch}": ${ids}\n` +
                'Specify one explicitly: `revpack prepare <ref>`',
            );
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Multiple open ')) throw err;
        if (err instanceof ReviewAssistError) throw err;
      }
    }

    throw new Error(
      'Could not determine which MR to prepare.\n' +
        'No ref provided, no existing bundle, and no open MR found for the current branch.\n' +
        'Run `revpack prepare <ref>` to specify one explicitly.',
    );
  }

  private async generateReviewPatchFromGit(target: ReviewTarget, progress?: PrepareProgress): Promise<string> {
    const baseSha = target.diffRefs.baseSha;
    const headSha = target.diffRefs.headSha;

    if (!baseSha || !headSha) {
      throw this.localPatchFailure(baseSha, headSha, 'MR/PR diff_refs.base_sha or diff_refs.head_sha is missing.');
    }

    try {
      return await this.revisionPatch(target, baseSha, headSha, progress);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw this.localPatchFailure(baseSha, headSha, message);
    }
  }

  private async revisionPatch(
    target: ReviewTarget,
    baseSha: string,
    headSha: string,
    progress?: PrepareProgress,
  ): Promise<string> {
    await this.ensureCommitsAvailableForDiff(target, baseSha, headSha, progress);
    if (!this.provider.diffFromMergeBase) return this.git.diffForReview(baseSha, headSha);

    // Both tips can exist in a shallow clone without any history connecting them.
    let ancestor = await this.git.mergeBase(baseSha, headSha).catch(() => null);
    for (const depth of [{ deepen: 64 }, { unshallow: true }]) {
      if (ancestor || !(await this.git.isShallow())) break;
      progress?.('Fetching branch history to find the pull request merge base.');
      const options = { ...depth, noTags: true, progress: !!progress };
      const baseRemote = this.checkoutRemote(target);
      // The PR ref lives in the base repository even if the fork branch is gone.
      const prRef = this.provider.getSourceRefspec?.(target);
      const sourceRemote =
        !prRef && target.headRepository ? this.provider.getCloneUrl(target.headRepository) : baseRemote;
      await this.git.fetchBranch(prRef ?? target.sourceBranch, sourceRemote, options);
      await this.git.fetchBranch(target.targetBranch, baseRemote, options);
      ancestor = await this.git.mergeBase(baseSha, headSha).catch(() => null);
    }
    if (!ancestor) throw new Error('Could not find a common ancestor for the pull request commits.');
    return this.git.diffForReview(ancestor, headSha);
  }

  private async resolveThreadContexts(
    target: ReviewTarget,
    threads: ReviewThread[],
    latestPatchContent: string,
  ): Promise<ReviewThread[]> {
    const localPatchByRevision = new Map<string, Promise<string | null>>();
    const threadsWithContext: ReviewThread[] = [];

    for (const thread of threads) {
      const position = thread.position;
      if (!position || (position.oldLine == null && position.newLine == null)) {
        threadsWithContext.push(thread);
        continue;
      }

      const embeddedPatch = thread.threadContext?.patch;
      const baseSha = position.baseSha;
      const headSha = position.headSha;
      let localPatch: string | null = null;

      if (
        headSha &&
        sameCommitSha(headSha, target.diffRefs.headSha) &&
        (!baseSha || sameCommitSha(baseSha, target.diffRefs.baseSha))
      ) {
        localPatch = latestPatchContent;
      } else if (baseSha && headSha) {
        const revisionKey = `${baseSha.toLowerCase()}:${headSha.toLowerCase()}`;
        let patch = localPatchByRevision.get(revisionKey);
        if (!patch) {
          patch = this.loadLocalThreadRevisionPatch(target, baseSha, headSha);
          localPatchByRevision.set(revisionKey, patch);
        }
        localPatch = await patch;
      }

      if (localPatch && extractDiffContext(position, parsePatch(localPatch))) {
        threadsWithContext.push({ ...thread, threadContext: { patch: localPatch } });
      } else if (embeddedPatch && extractDiffContext(position, parsePatch(embeddedPatch))) {
        threadsWithContext.push({ ...thread, threadContext: { patch: embeddedPatch } });
      } else {
        const unavailableReason =
          baseSha && headSha
            ? localPatch
              ? `Diff for Thread Revision ${shortSha(headSha)} does not contain this thread position.`
              : `Historical diff for Thread Revision ${shortSha(headSha)} could not be retrieved from local Git.`
            : 'The provider did not return embedded context or a complete Thread Revision for local Git.';
        threadsWithContext.push({ ...thread, threadContext: { unavailableReason } });
      }
    }

    return threadsWithContext;
  }

  private async loadLocalThreadRevisionPatch(
    target: ReviewTarget,
    baseSha: string,
    headSha: string,
  ): Promise<string | null> {
    try {
      const patch = await this.revisionPatch(target, baseSha, headSha);
      return patch.trim() ? patch : null;
    } catch {
      return null;
    }
  }

  private async ensureCommitsAvailableForDiff(
    target: ReviewTarget,
    baseSha: string,
    headSha: string,
    progress?: PrepareProgress,
  ): Promise<void> {
    let missing = await this.missingCommits(baseSha, headSha);
    if (missing.length === 0) return;

    const fetchErrors: string[] = [];
    const reportFetch = progress !== undefined;

    if (reportFetch) {
      progress(
        `Fetching additional Git objects needed to generate the review patch (${missing.map(shortSha).join(', ')}).`,
      );
    }

    const baseRepoRemote = this.baseRepositoryRemoteForFork(target);
    const baseObjectRemotes = baseRepoRemote ? ['origin', baseRepoRemote] : ['origin'];

    if (this.provider.supportsDirectCommitFetch !== false) {
      missing = await this.tryFetchMissingCommitsFromRemotes(
        missing,
        baseSha,
        headSha,
        baseObjectRemotes,
        fetchErrors,
        reportFetch,
      );
      if (missing.length === 0) return;
    }

    missing = await this.tryFetchBranchFromRemotes(
      target.targetBranch,
      baseSha,
      headSha,
      baseObjectRemotes,
      fetchErrors,
      reportFetch,
    );
    if (missing.length === 0) return;

    if (target.sourceBranch && target.sourceBranch !== target.targetBranch) {
      missing = await this.tryFetchBranchFromRemotes(
        target.sourceBranch,
        baseSha,
        headSha,
        ['origin'],
        fetchErrors,
        reportFetch,
      );
      if (missing.length === 0) return;
    }

    // When the provider does not support direct SHA fetch (e.g. Bitbucket Cloud),
    // shallow branch fetches may miss an older recorded base commit that is no
    // longer at the branch tip. Try a full (non-shallow) branch fetch to resolve it.
    if (this.provider.supportsDirectCommitFetch === false) {
      missing = await this.tryFetchBranchFromRemotes(
        target.targetBranch,
        baseSha,
        headSha,
        baseObjectRemotes,
        fetchErrors,
        reportFetch,
        { deep: true },
      );
      if (missing.length === 0) return;
    }

    missing = await this.tryFetchAllFromRemotes(baseSha, headSha, baseObjectRemotes, fetchErrors, reportFetch);
    if (missing.length > 0) {
      const details =
        fetchErrors.length > 0 ? `\n\nFetch attempts:\n${fetchErrors.map((e) => `  ${e}`).join('\n')}` : '';
      throw new Error(`Required commit(s) not available locally: ${missing.join(', ')}.${details}`);
    }
  }

  private baseRepositoryRemoteForFork(target: ReviewTarget): string | null {
    return target.headRepository ? this.provider.getCloneUrl(target.repository) : null;
  }

  private async tryFetchMissingCommitsFromRemotes(
    missing: string[],
    baseSha: string,
    headSha: string,
    remotes: string[],
    fetchErrors: string[],
    reportFetch: boolean,
  ): Promise<string[]> {
    let stillMissing = missing;

    for (const remote of remotes) {
      await this.fetchMissingCommits(stillMissing, remote, fetchErrors, reportFetch);
      stillMissing = await this.missingCommits(baseSha, headSha);
      if (stillMissing.length === 0) return [];
    }

    return stillMissing;
  }

  private async tryFetchBranchFromRemotes(
    branch: string,
    baseSha: string,
    headSha: string,
    remotes: string[],
    fetchErrors: string[],
    reportFetch: boolean,
    options?: { deep?: boolean },
  ): Promise<string[]> {
    let stillMissing: string[] = [];

    for (const remote of remotes) {
      try {
        await this.git.fetchBranch(branch, remote, {
          ...(options?.deep ? { unshallow: true } : { depth: 1 }),
          noTags: true,
          progress: reportFetch,
        });
      } catch (err) {
        fetchErrors.push(`git fetch ${remote} ${branch}: ${err instanceof Error ? err.message : String(err)}`);
      }

      stillMissing = await this.missingCommits(baseSha, headSha);
      if (stillMissing.length === 0) return [];
    }

    return stillMissing;
  }

  private async tryFetchAllFromRemotes(
    baseSha: string,
    headSha: string,
    remotes: string[],
    fetchErrors: string[],
    reportFetch: boolean,
  ): Promise<string[]> {
    let stillMissing: string[] = [];

    for (const remote of remotes) {
      try {
        // A depth-1 retry would cut the history already used for the PR diff.
        await this.git.fetch(remote, {
          ...(this.provider.diffFromMergeBase ? {} : { depth: 1 }),
          noTags: true,
          progress: reportFetch,
        });
      } catch (err) {
        fetchErrors.push(`git fetch ${remote}: ${err instanceof Error ? err.message : String(err)}`);
      }

      stillMissing = await this.missingCommits(baseSha, headSha);
      if (stillMissing.length === 0) return [];
    }

    return stillMissing;
  }

  private async fetchMissingCommits(
    missing: string[],
    remote: string,
    fetchErrors: string[],
    reportFetch: boolean,
  ): Promise<void> {
    for (const sha of missing) {
      if (isAbbreviatedCommitSha(sha)) continue;

      try {
        await this.git.fetchCommit(sha, remote, { depth: 1, noTags: true, progress: reportFetch });
      } catch (err) {
        fetchErrors.push(`git fetch ${remote} ${sha}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async missingCommits(baseSha: string, headSha: string): Promise<string[]> {
    const checks = await Promise.all([
      this.git.hasCommit(baseSha).then((ok) => (ok ? null : baseSha)),
      this.git.hasCommit(headSha).then((ok) => (ok ? null : headSha)),
    ]);
    return checks.filter((sha): sha is string => sha !== null);
  }

  private async fetchCheckoutFallback(
    target: ReviewTarget,
    fallback: CheckoutFallbackRef | null,
    sourceError: unknown,
  ): Promise<string> {
    if (!fallback) {
      throw this.sourceBranchCheckoutError(target, sourceError);
    }

    try {
      const remote = this.checkoutRemote(target);
      await this.git.fetchRef(remote, fallback.remoteRef, fallback.localBranch);
      return fallback.localBranch;
    } catch (fallbackError) {
      throw this.checkoutFallbackError(target, sourceError, fallbackError);
    }
  }

  private checkoutRemote(target: ReviewTarget): string {
    return target.headRepository ? this.provider.getCloneUrl(target.repository) : 'origin';
  }

  private checkoutFallbackError(target: ReviewTarget, sourceError: unknown, fallbackError: unknown): Error {
    return (
      this.provider.formatCheckoutFallbackError?.(target, sourceError, fallbackError) ??
      new Error(
        [
          `Could not check out ${formatTargetKind(target)} ${formatTargetDisplayId(target)}.`,
          '',
          `Source branch fetch failed: ${errorMessage(sourceError)}`,
          `Fallback ref fetch failed: ${errorMessage(fallbackError)}`,
        ].join('\n'),
        { cause: fallbackError },
      )
    );
  }

  private sourceBranchCheckoutError(target: ReviewTarget, sourceError: unknown): Error {
    const targetKind = formatTargetKind(target);
    const targetDisplayId = formatTargetDisplayId(target);
    const repoDetail = target.headRepository
      ? `Source repository: ${target.headRepository}`
      : `Repository: ${target.repository}`;
    const msg = errorMessage(sourceError);
    const isMissingRef =
      /could(?:n't| not) find remote ref/i.test(msg) || /remote branch .+ not found in upstream/i.test(msg);
    const detail = isMissingRef
      ? [
          `The source branch "${target.sourceBranch}" is no longer reachable.`,
          repoDetail,
          '',
          `revpack checks out this target by fetching its source branch from Git. This provider did not expose a checkout fallback ref, so the target can only be checked out while the source branch or head commit is reachable.`,
        ]
      : [
          `Failed to fetch source branch "${target.sourceBranch}".`,
          repoDetail,
          '',
          `revpack checks out this target by fetching its source branch from Git. This provider did not expose a checkout fallback ref, so a successful fetch is required.`,
        ];
    return new Error(
      [
        `Could not check out ${targetKind} ${targetDisplayId}.`,
        '',
        ...detail,
        '',
        `Source branch fetch failed: ${msg}`,
      ].join('\n'),
      { cause: sourceError },
    );
  }

  private isAllowedCheckoutBranch(target: CheckoutBranchTarget, branch: string): boolean {
    const fallbackBranch = this.provider.getCheckoutFallbackBranch?.(target) ?? null;
    return branch === 'HEAD' || branch === target.sourceBranch || branch === fallbackBranch;
  }

  private reviewDiffsFromPatch(patchContent: string): ReviewDiff[] {
    const lineMap = parsePatch(patchContent);
    const patchSections = WorkspaceManager.splitPatchByFile(patchContent);

    return lineMap.files.map((file, index) => ({
      oldPath: file.oldPath,
      newPath: file.newPath,
      diff: this.stripGitDiffHeader(patchSections[index] ?? ''),
      newFile: file.status === 'added',
      renamedFile: file.status === 'renamed',
      deletedFile: file.status === 'deleted',
    }));
  }

  private stripGitDiffHeader(patchSection: string): string {
    const lines = patchSection.split('\n');
    const diffStart = lines.findIndex(
      (line) => line.startsWith('--- ') || line.startsWith('@@ ') || line.startsWith('Binary files '),
    );
    return diffStart >= 0 ? lines.slice(diffStart).join('\n') : '';
  }

  private localPatchFailure(baseSha: string, headSha: string, reason: string): Error {
    return new Error(
      `revpack could not generate the review patch from local Git.\n\n` +
        `Required range:\n` +
        `  base: ${baseSha || '<missing>'}\n` +
        `  head: ${headSha || '<missing>'}\n\n` +
        `Reason:\n` +
        `  ${reason.replace(/\n/g, '\n  ')}\n\n` +
        `The prepared review bundle would be incomplete, so prepare was aborted.`,
    );
  }

  private wrapManagedComment(body: string, attribution: PublishAttribution): string {
    const footer = renderPublishAttributionFooter(this.provider.providerType, attribution);
    if (this.provider.providerType === 'bitbucket-cloud') return `${body}${footer}`;
    return `${ReviewOrchestrator.COMMENT_MARKER}\n${body}${footer}`;
  }

  private wrapReviewNote(body: string): string {
    return `${body}${renderPublishAttributionFooter(this.provider.providerType, { kind: 'generation' })}`;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortSha(sha: string): string {
  return sha ? sha.slice(0, 8) : '<missing>';
}

function isAbbreviatedCommitSha(sha: string): boolean {
  return /^[0-9a-f]{7,39}$/i.test(sha);
}
