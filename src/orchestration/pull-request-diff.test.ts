import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BitbucketCloudProvider } from '../providers/bitbucket/bitbucket-cloud-provider.js';
import { GitHubProvider } from '../providers/github/github-provider.js';
import type { ReviewProvider } from '../providers/provider.js';
import { GitHelper } from '../workspace/git-helper.js';
import { ReviewOrchestrator } from './orchestrator.js';

describe.skipIf(process.env.REVPACK_MUTATION_TEST === '1')('PR diffs in a shallow clone', () => {
  let repo: string;
  const date = '2026-01-01T00:00:00Z';

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'revpack-pr-'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(repo, { recursive: true, force: true });
  });

  function divergingBranches() {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    const commit = (file: string, value: string, message: string) => {
      writeFileSync(join(repo, file), value + '\n');
      git('add', file);
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };

    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Local Tester');
    git('config', 'user.email', 'local@example.com');
    commit('config', 'original', 'Initial commit');
    git('branch', 'feature');
    commit('config', 'changed', 'Same change on main');
    const destination = commit('only-on-main', 'main', 'Unrelated change');
    git('switch', '-q', 'feature');
    const previous = commit('config', 'changed', 'First feature commit');
    const head = commit('extra', 'added', 'Second feature commit');
    return { git, destination, previous, head, remote: pathToFileURL(repo).href };
  }

  async function checkPullRequest(provider: ReviewProvider, workingDir: string, destination: string) {
    const orchestrator = new ReviewOrchestrator({ provider, workingDir });
    const { bundle } = await orchestrator.prepare('42', 'workspace/repo');
    const read = (file: string) => readFileSync(join(workingDir, '.revpack', file), 'utf8');
    expect(bundle.target.diffRefs.baseSha).toBe(destination);
    expect(bundle.diffs.map((file) => file.newPath)).toEqual(['config', 'extra']);
    expect(read('threads/T-001.md')).toContain('+ |    1 │ changed');
    expect(read('commits.md')).toContain('First feature commit');
    expect(read('commits.md')).toContain('Second feature commit');
    expect(read('commits.md')).not.toContain('Unrelated change');
    return read;
  }

  it('uses the Bitbucket merge base for current and historical thread excerpts', async () => {
    const { git, destination, previous, head, remote } = divergingBranches();
    git('clone', '-q', '--depth=1', '--branch=feature', remote, 'checkout');
    const comments = [head, previous, 'abcdef123456'].map((revision, id) => ({
      id: id + 1,
      content: { raw: 'Check the setting' },
      inline: { path: 'config', to: 1 },
      created_on: date,
      updated_on: date,
      links: {
        code: {
          href: `https://api.bitbucket.org/2.0/repositories/workspace/repo/diff/${revision}..${destination}?topic=true`,
        },
      },
    }));
    vi.stubGlobal('fetch', (url: string) => {
      if (url.includes('/comments')) return Response.json({ values: comments });
      if (url.includes('/tasks')) return Response.json({ values: [] });
      return Response.json({
        id: 42,
        title: 'PR',
        state: 'OPEN',
        created_on: date,
        updated_on: date,
        source: { branch: { name: 'feature' }, commit: { hash: head } },
        destination: { branch: { name: 'main' }, commit: { hash: destination } },
      });
    });

    const provider = new BitbucketCloudProvider('local@example.com', 'unused');
    vi.spyOn(provider, 'getCloneUrl').mockReturnValue(remote);
    const read = await checkPullRequest(provider, join(repo, 'checkout'), destination);
    expect(provider.getCloneUrl).not.toHaveBeenCalled();
    expect(read('threads/T-002.md')).toContain('+ |    1 │ changed');
    expect(read('threads/T-003.md')).toContain('Thread Context unavailable');
  }, 20000);

  it('deepens the GitHub PR ref in the base repo when the fork branch is unavailable', async () => {
    const { git, destination, head, remote } = divergingBranches();
    git('update-ref', 'refs/pull/42/head', head);
    git('switch', '-q', 'main');
    const workingDir = await GitHelper.cloneAndCheckoutRef(remote, 'refs/pull/42/head', 'from-fork', repo, 'checkout');
    const provider = new GitHubProvider(undefined, 'unused');
    vi.spyOn(provider, 'getCloneUrl').mockImplementation((name) => {
      expect(name).toBe('workspace/repo');
      return remote;
    });
    vi.stubGlobal('fetch', (url: string) => {
      if (url.endsWith('/graphql')) {
        const comment = {
          id: '1',
          body: 'Check the setting',
          path: 'config',
          originalLine: 1,
          originalCommit: { oid: head },
          createdAt: date,
          updatedAt: date,
        };
        const nodes = [{ id: 'thread', isResolved: false, comments: { nodes: [comment] } }];
        const reviewThreads = { nodes, pageInfo: { hasNextPage: false } };
        return Response.json({ data: { repository: { pullRequest: { reviewThreads } } } });
      }
      return Response.json({
        number: 42,
        title: 'PR',
        state: 'open',
        created_at: date,
        updated_at: date,
        head: { ref: 'from-fork', sha: head, repo: { full_name: 'alice/repo' } },
        base: { ref: 'main', sha: destination },
      });
    });

    await checkPullRequest(provider, workingDir, destination);
  }, 20000);
});
