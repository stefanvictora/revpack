import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthenticationError, ProviderError } from '../../core/errors.js';
import type { ReviewTargetRef } from '../../core/types.js';
import { BitbucketCloudProvider } from './bitbucket-cloud-provider.js';

const ref: ReviewTargetRef = {
  provider: 'bitbucket-cloud',
  repository: 'workspace/repo',
  targetType: 'pull_request',
  targetId: '42',
};

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
}

function pullRequest(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 42,
    title: 'Add Bitbucket support',
    description: 'PR body',
    summary: { raw: 'Summary body' },
    state: 'OPEN',
    author: { display_name: 'Alice Example', nickname: 'alice', account_id: 'abc123' },
    source: {
      branch: { name: 'feature/bitbucket' },
      commit: { hash: 'head-sha' },
      repository: { full_name: 'workspace/repo' },
    },
    destination: {
      branch: { name: 'main' },
      commit: { hash: 'base-sha' },
      repository: { full_name: 'workspace/repo' },
    },
    links: { html: { href: 'https://bitbucket.org/workspace/repo/pull-requests/42' } },
    created_on: '2026-01-01T00:00:00.000000+00:00',
    updated_on: '2026-01-02T00:00:00.000000+00:00',
    ...overrides,
  };
}

function comment(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 100,
    content: {
      raw: 'Top-level comment **markdown**',
      markup: 'Top-level comment **markup**',
      html: '<p>Top-level comment <strong>markdown</strong></p>',
    },
    user: { display_name: 'Bob Reviewer', nickname: 'bob', account_id: 'bob-id' },
    created_on: '2026-01-03T00:00:00.000000+00:00',
    updated_on: '2026-01-03T00:00:00.000000+00:00',
    deleted: false,
    ...overrides,
  };
}

function installFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return handler(url, init);
    }),
  );
}

function requestBodyJson(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== 'string') throw new Error('Expected request body to be a string');
  return JSON.parse(init.body);
}

describe('BitbucketCloudProvider.resolveTarget', () => {
  const provider = new BitbucketCloudProvider('user@example.com', 'api-token');

  it('parses Bitbucket Cloud pull request URLs', () => {
    expect(provider.resolveTarget('https://bitbucket.org/workspace/repo/pull-requests/42')).toEqual(ref);
    expect(provider.resolveTarget('http://bitbucket.org/workspace/repo/pull-requests/42')).toEqual(ref);
    expect(provider.resolveTarget('https://bitbucket.org/workspace/repo/pull-requests/42/')).toEqual(ref);
    expect(provider.resolveTarget('https://bitbucket.org/workspace/repo/pull-requests/42?tab=diff')).toEqual(ref);
    expect(provider.resolveTarget('https://bitbucket.org/workspace/repo/pull-requests/42#comment-1')).toEqual(ref);
  });

  it('resolves Bitbucket Cloud overview URLs to the same pull request', () => {
    const url = 'https://bitbucket.org/workspace/repo/pull-requests/42/overview';
    expect(provider.resolveTarget(url)).toEqual(ref);
    expect(provider.resolveTarget(`${url}/?tab=diff#comment-1`)).toEqual(ref);
    expect(() => provider.resolveTarget(`${url}/files`)).toThrow(ProviderError);
    expect(() => provider.resolveTarget(`https://example.com/?next=${url}`)).toThrow(ProviderError);
  });

  it('parses compact refs without changing persisted target ids', () => {
    expect(provider.resolveTarget('#42')).toEqual({ ...ref, repository: '' });
    expect(provider.resolveTarget('42')).toEqual({ ...ref, repository: '' });
    expect(provider.resolveTarget('workspace/repo#42')).toEqual(ref);
    expect(provider.resolveTarget('workspace/repo/pull-requests/42')).toEqual(ref);
  });

  it('rejects Bitbucket Server/Data Center-style URLs clearly', () => {
    expect(() =>
      provider.resolveTarget('https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/42'),
    ).toThrow(ProviderError);
    expect(() =>
      provider.resolveTarget('https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/42'),
    ).toThrow('Bitbucket Server/Data Center pull request URLs are not supported');
    expect(() =>
      provider.resolveTarget('https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/42/overview'),
    ).toThrow('Bitbucket Server/Data Center pull request URLs are not supported');
    expect(() =>
      provider.resolveTarget('https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/42/diff?until=abc'),
    ).toThrow('Bitbucket Server/Data Center pull request URLs are not supported');
  });

  it('rejects unparseable refs', () => {
    expect(() => provider.resolveTarget('not-a-ref')).toThrow('Cannot parse Bitbucket Cloud target reference');
    expect(() => provider.resolveTarget('workspace/repo#42suffix')).toThrow(
      'Cannot parse Bitbucket Cloud target reference',
    );
    expect(() => provider.resolveTarget('workspace/repo/pull-requests/42/files')).toThrow(
      'Cannot parse Bitbucket Cloud target reference',
    );
    expect(() => provider.resolveTarget('42suffix')).toThrow('Cannot parse Bitbucket Cloud target reference');
  });
});

describe('BitbucketCloudProvider target reads', () => {
  let provider: BitbucketCloudProvider;

  beforeEach(() => {
    provider = new BitbucketCloudProvider('user@example.com', 'api-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps pull request snapshots to provider-neutral targets', async () => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42');
      expect(init?.headers).toMatchObject({
        Authorization: `Basic ${Buffer.from('user@example.com:api-token').toString('base64')}`,
      });
      return jsonResponse(pullRequest());
    });

    await expect(provider.getTargetSnapshot(ref)).resolves.toEqual({
      provider: 'bitbucket-cloud',
      repository: 'workspace/repo',
      targetType: 'pull_request',
      targetId: '42',
      title: 'Add Bitbucket support',
      description: 'PR body',
      author: 'alice',
      state: 'OPEN',
      sourceBranch: 'feature/bitbucket',
      targetBranch: 'main',
      webUrl: 'https://bitbucket.org/workspace/repo/pull-requests/42',
      createdAt: '2026-01-01T00:00:00.000000+00:00',
      updatedAt: '2026-01-02T00:00:00.000000+00:00',
      labels: [],
      diffRefs: {
        baseSha: 'base-sha',
        headSha: 'head-sha',
        startSha: 'base-sha',
      },
    });
  });

  it('expands abbreviated pull request commit hashes for snapshots', async () => {
    const urls: string[] = [];
    installFetch((url) => {
      urls.push(url);
      if (url.endsWith('/commit/0731551ad420')) {
        return jsonResponse({ type: 'commit', hash: '0731551ad42031e97ee04a34c7fe40e3bd906833' });
      }
      if (url.endsWith('/commit/fb0aebbd3d5b')) {
        return jsonResponse({ type: 'commit', hash: 'fb0aebbd3d5b858c6024745659c9f4211d186589' });
      }
      return jsonResponse(
        pullRequest({
          source: {
            branch: { name: 'pr-test' },
            commit: { hash: 'fb0aebbd3d5b' },
            repository: { full_name: 'workspace/repo' },
          },
          destination: {
            branch: { name: 'main' },
            commit: { hash: '0731551ad420' },
            repository: { full_name: 'workspace/repo' },
          },
        }),
      );
    });

    const snapshot = provider.getTargetSnapshot(ref);
    const [target, versions] = await Promise.all([snapshot, provider.getDiffVersions(ref, snapshot)]);
    expect(versions[0].headCommitSha).toBe(target.diffRefs.headSha);
    expect(target.diffRefs).toEqual({
      baseSha: '0731551ad42031e97ee04a34c7fe40e3bd906833',
      headSha: 'fb0aebbd3d5b858c6024745659c9f4211d186589',
      startSha: '0731551ad42031e97ee04a34c7fe40e3bd906833',
    });
    expect(urls).toEqual([
      'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42',
      'https://api.bitbucket.org/2.0/repositories/workspace/repo/commit/0731551ad420',
      'https://api.bitbucket.org/2.0/repositories/workspace/repo/commit/fb0aebbd3d5b',
    ]);
  });

  it('falls back across nullable description, author, and URL fields', async () => {
    installFetch(() =>
      jsonResponse(
        pullRequest({
          description: null,
          author: { display_name: 'Display Name', nickname: null, account_id: 'account-id' },
          links: null,
        }),
      ),
    );

    const target = await provider.getTargetSnapshot(ref);
    expect(target.description).toBe('Summary body');
    expect(target.author).toBe('Display Name');
    expect(target.webUrl).toBe('https://bitbucket.org/workspace/repo/pull-requests/42');
  });

  it('marks fork pull requests with headRepository', async () => {
    installFetch(() =>
      jsonResponse(
        pullRequest({
          source: {
            branch: { name: 'feature/fork' },
            commit: { hash: 'fork-head' },
            repository: { full_name: 'contributor/repo' },
          },
        }),
      ),
    );

    const target = await provider.getTargetSnapshot(ref);
    expect(target.headRepository).toBe('contributor/repo');
    expect(target.sourceBranch).toBe('feature/fork');
  });

  it('lists open pull requests and supports source-branch lookup', async () => {
    const urls: string[] = [];
    installFetch((url) => {
      urls.push(url);
      return jsonResponse({ values: [pullRequest({ id: 1 })] });
    });

    await expect(provider.listOpenReviewTargets('workspace/repo')).resolves.toHaveLength(1);
    await expect(provider.findTargetByBranch('workspace/repo', 'feature/bitbucket')).resolves.toHaveLength(1);

    expect(urls[0]).toBe(
      'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests?state=OPEN&pagelen=50',
    );
    expect(urls[1]).toContain('state=OPEN');
    expect(urls[1]).toContain('q=source.branch.name');
  });

  it('follows Bitbucket pagination links', async () => {
    installFetch((url) => {
      if (url.includes('page=2')) return jsonResponse({ values: [pullRequest({ id: 2 })] });
      return jsonResponse({
        values: [pullRequest({ id: 1 })],
        next: 'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests?page=2',
      });
    });

    const targets = await provider.listOpenReviewTargets('workspace/repo');
    expect(targets.map((target) => target.targetId)).toEqual(['1', '2']);
  });

  it.each([
    'https://other.example/next',
    'http://api.bitbucket.org/next',
    'https://user@api.bitbucket.org/next',
    'https://:password@api.bitbucket.org/next',
    'invalid URL',
  ])('rejects invalid pagination links before making an authenticated request to %s', async (next) => {
    installFetch(() => jsonResponse({ values: [], next }));
    await expect(provider.listAllThreads(ref)).rejects.toMatchObject({
      provider: 'bitbucket-cloud',
      message: 'Invalid Bitbucket Cloud pagination URL.',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('stops pagination before requesting the same page twice', async () => {
    let calls = 0;
    installFetch((url) => jsonResponse({ values: [], next: ++calls === 1 ? url + '#again' : null }));
    await expect(provider.listAllThreads(ref)).rejects.toMatchObject({
      provider: 'bitbucket-cloud',
      message: 'Repeated Bitbucket Cloud pagination URL.',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('uses pull request head metadata as the synthetic diff version', async () => {
    const urls: string[] = [];
    installFetch((url) => {
      urls.push(url);
      if (url.endsWith('/commit/0731551ad420')) {
        return jsonResponse({ type: 'commit', hash: '0731551ad42031e97ee04a34c7fe40e3bd906833' });
      }
      if (url.endsWith('/commit/fb0aebbd3d5b')) {
        return jsonResponse({ type: 'commit', hash: 'fb0aebbd3d5b858c6024745659c9f4211d186589' });
      }
      return jsonResponse(pullRequest());
    });

    await expect(provider.getDiffVersions(ref)).resolves.toEqual([
      {
        provider: 'bitbucket-cloud',
        targetRef: ref,
        versionId: 'head-sha',
        headCommitSha: 'head-sha',
        baseCommitSha: 'base-sha',
        startCommitSha: 'base-sha',
        createdAt: '2026-01-02T00:00:00.000000+00:00',
      },
    ]);
    expect(urls).toEqual(['https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42']);
    expect(urls.some((url) => url.includes('/diffstat'))).toBe(false);
    expect(urls.some((url) => url.endsWith('/patch'))).toBe(false);
  });

  it('updates pull request descriptions through the pullrequests API', async () => {
    const description = 'Changes\n- One\n- Two';
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42');
      expect(init?.method).toBe('PUT');
      expect(requestBodyJson(init)).toEqual({ description });
      return jsonResponse(pullRequest({ description }));
    });

    await provider.updateDescription(ref, description);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('posts replies with a top-level parent comment id', async () => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments');
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
      expect(requestBodyJson(init)).toEqual({
        content: { raw: 'reply body' },
        parent: { id: 100 },
      });
      return jsonResponse(comment({ id: 101, content: { raw: 'reply body' }, parent: { id: 100 } }));
    });

    await provider.postReply(ref, '100', 'reply body');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('separates lists from prose in replies, findings and review notes', async () => {
    const body = 'Changes\n- One\n- Two\n\nNext steps\n1. Check\n2. Publish';
    const content = { raw: 'Changes\n\n- One\n- Two\n\nNext steps\n\n1. Check\n2. Publish' };
    const requests: unknown[] = [];
    installFetch((_, init) => {
      requests.push(requestBodyJson(init));
      return jsonResponse(comment());
    });

    await provider.postReply(ref, '100', body);
    await provider.createThread(ref, body, { oldPath: 'a.ts', newPath: 'a.ts', newLine: 3 });
    await provider.createNote(ref, body);
    await provider.updateNote(ref, '104', body);

    expect(requests).toEqual([
      { content, parent: { id: 100 } },
      { content, inline: { path: 'a.ts', to: 3 } },
      { content },
      { content },
    ]);
  });

  it('resolves top-level comment threads through the resolve endpoint', async () => {
    installFetch((url, init) => {
      expect(url).toBe(
        'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments/100/resolve',
      );
      expect(init?.method).toBe('POST');
      expect(init?.body).toBeUndefined();
      expect(new Headers(init?.headers).has('Content-Type')).toBe(false);
      return new Response(null, { status: 204 });
    });

    await provider.resolveThread(ref, '100');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 8])('uses to for a single new line (oldLine %s)', async (oldLine) => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments');
      expect(init?.method).toBe('POST');
      expect(requestBodyJson(init)).toEqual({
        content: { raw: 'new-side finding' },
        inline: { path: 'src/new.ts', to: 12 },
      });
      return jsonResponse(comment({ id: 102, content: { raw: 'new-side finding' } }));
    });

    await expect(
      provider.createThread(ref, 'new-side finding', {
        oldPath: 'src/old.ts',
        newPath: 'src/new.ts',
        oldLine,
        newLine: 12,
      }),
    ).resolves.toBe('102');
  });

  it('creates old-side inline comments with path and from line', async () => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments');
      expect(init?.method).toBe('POST');
      expect(requestBodyJson(init)).toEqual({
        content: { raw: 'old-side finding' },
        inline: { path: 'src/old.ts', from: 8 },
      });
      return jsonResponse(comment({ id: 103, content: { raw: 'old-side finding' } }));
    });

    await expect(
      provider.createThread(ref, 'old-side finding', {
        oldPath: 'src/old.ts',
        newPath: 'src/new.ts',
        oldLine: 8,
      }),
    ).resolves.toBe('103');
  });

  it('creates new-side code spans with start_to and to lines', async () => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments');
      expect(init?.method).toBe('POST');
      expect(requestBodyJson(init)).toEqual({
        content: { raw: 'new-side range finding' },
        inline: { path: 'src/new.ts', to: 12, start_to: 9 },
      });
      return jsonResponse(comment({ id: 107, content: { raw: 'new-side range finding' } }));
    });

    await expect(
      provider.createThread(ref, 'new-side range finding', {
        oldPath: 'src/old.ts',
        newPath: 'src/new.ts',
        oldStartLine: 7,
        oldLine: 10,
        newStartLine: 9,
        newLine: 12,
      }),
    ).resolves.toBe('107');
  });

  it.each([undefined, 12])('preserves old-side spans (end newLine %s)', async (newLine) => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments');
      expect(init?.method).toBe('POST');
      expect(requestBodyJson(init)).toEqual({
        content: { raw: 'old-side range finding' },
        inline: { path: 'src/old.ts', from: 8, start_from: 5 },
      });
      return jsonResponse(comment({ id: 108, content: { raw: 'old-side range finding' } }));
    });

    await expect(
      provider.createThread(ref, 'old-side range finding', {
        oldPath: 'src/old.ts',
        newPath: 'src/new.ts',
        oldStartLine: 5,
        oldLine: 8,
        newLine,
      }),
    ).resolves.toBe('108');
  });

  it('creates top-level review notes without an inline anchor', async () => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments');
      expect(init?.method).toBe('POST');
      expect(requestBodyJson(init)).toEqual({ content: { raw: 'review note' } });
      return jsonResponse(comment({ id: 104, content: { raw: 'review note' } }));
    });

    await expect(provider.createNote(ref, 'review note')).resolves.toBe('104');
  });

  it('creates top-level threads without an inline anchor when no position is provided', async () => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments');
      expect(init?.method).toBe('POST');
      expect(requestBodyJson(init)).toEqual({ content: { raw: 'general thread' } });
      return jsonResponse(comment({ id: 105, content: { raw: 'general thread' } }));
    });

    await expect(provider.createThread(ref, 'general thread')).resolves.toBe('105');
  });

  it('creates top-level threads without an inline anchor when the position has no line', async () => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments');
      expect(init?.method).toBe('POST');
      expect(requestBodyJson(init)).toEqual({ content: { raw: 'line-less thread' } });
      return jsonResponse(comment({ id: 106, content: { raw: 'line-less thread' } }));
    });

    await expect(
      provider.createThread(ref, 'line-less thread', {
        oldPath: 'src/old.ts',
        newPath: 'src/new.ts',
      }),
    ).resolves.toBe('106');
  });

  it('updates existing notes through the pull request comment endpoint', async () => {
    installFetch((url, init) => {
      expect(url).toBe('https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments/104');
      expect(init?.method).toBe('PUT');
      expect(requestBodyJson(init)).toEqual({ content: { raw: 'updated note' } });
      return jsonResponse(comment({ id: 104, content: { raw: 'updated note' } }));
    });

    await provider.updateNote(ref, '104', 'updated note');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('BitbucketCloudProvider review comments', () => {
  let provider: BitbucketCloudProvider;

  beforeEach(() => {
    provider = new BitbucketCloudProvider('user@example.com', 'api-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps paginated Bitbucket comments into provider-neutral review threads', async () => {
    const firstPage = {
      values: [
        comment({
          id: 100,
          content: {
            raw: 'Global top-level **markdown**',
            markup: 'Global top-level markup',
            html: '<p>Global top-level <strong>markdown</strong></p>',
          },
        }),
        comment({
          id: 101,
          content: { raw: 'Inline new-side comment' },
          inline: { path: 'src/new.ts', to: 12 },
        }),
        comment({
          id: 102,
          content: { raw: 'Reply to global thread' },
          parent: { id: 100 },
          user: { display_name: 'Carol Reply', nickname: 'carol', account_id: 'carol-id' },
          created_on: '2026-01-03T01:00:00.000000+00:00',
          updated_on: '2026-01-03T01:00:00.000000+00:00',
        }),
      ],
      next: 'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments?page=2',
    };
    const secondPage = {
      values: [
        comment({
          id: 103,
          content: { raw: 'Inline old-side comment' },
          inline: { path: 'src/old.ts', from: 8 },
        }),
        comment({
          id: 104,
          content: { raw: 'Resolved top-level comment' },
          resolution: { id: 1 },
        }),
      ],
    };
    const urls: string[] = [];
    installFetch((url) => {
      urls.push(url);
      return jsonResponse(url.includes('page=2') ? secondPage : firstPage);
    });

    const threads = await provider.listAllThreads(ref);

    expect(urls).toEqual([
      'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments?pagelen=100',
      'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments?page=2',
    ]);
    expect(threads).toEqual([
      {
        provider: 'bitbucket-cloud',
        targetRef: ref,
        threadId: '100',
        resolved: false,
        resolvable: true,
        position: undefined,
        comments: [
          {
            id: '100',
            body: 'Global top-level **markdown**',
            author: 'bob',
            createdAt: '2026-01-03T00:00:00.000000+00:00',
            updatedAt: '2026-01-03T00:00:00.000000+00:00',
            origin: 'human',
            system: false,
          },
          {
            id: '102',
            body: 'Reply to global thread',
            author: 'carol',
            createdAt: '2026-01-03T01:00:00.000000+00:00',
            updatedAt: '2026-01-03T01:00:00.000000+00:00',
            origin: 'human',
            system: false,
          },
        ],
      },
      {
        provider: 'bitbucket-cloud',
        targetRef: ref,
        threadId: '101',
        resolved: false,
        resolvable: true,
        position: {
          filePath: 'src/new.ts',
          oldLine: undefined,
          newLine: 12,
          oldPath: 'src/new.ts',
          newPath: 'src/new.ts',
        },
        comments: [
          {
            id: '101',
            body: 'Inline new-side comment',
            author: 'bob',
            createdAt: '2026-01-03T00:00:00.000000+00:00',
            updatedAt: '2026-01-03T00:00:00.000000+00:00',
            origin: 'human',
            system: false,
          },
        ],
      },
      {
        provider: 'bitbucket-cloud',
        targetRef: ref,
        threadId: '103',
        resolved: false,
        resolvable: true,
        position: {
          filePath: 'src/old.ts',
          oldLine: 8,
          newLine: undefined,
          oldPath: 'src/old.ts',
          newPath: 'src/old.ts',
        },
        comments: [
          {
            id: '103',
            body: 'Inline old-side comment',
            author: 'bob',
            createdAt: '2026-01-03T00:00:00.000000+00:00',
            updatedAt: '2026-01-03T00:00:00.000000+00:00',
            origin: 'human',
            system: false,
          },
        ],
      },
      {
        provider: 'bitbucket-cloud',
        targetRef: ref,
        threadId: '104',
        resolved: true,
        resolvable: true,
        position: undefined,
        comments: [
          {
            id: '104',
            body: 'Resolved top-level comment',
            author: 'bob',
            createdAt: '2026-01-03T00:00:00.000000+00:00',
            updatedAt: '2026-01-03T00:00:00.000000+00:00',
            origin: 'human',
            system: false,
          },
        ],
      },
    ]);
  });

  it('maps a historical source..destination code link to a Thread Revision without fetching its diff', async () => {
    const baseSha = '0731551ad42031e97ee04a34c7fe40e3bd906833';
    const headSha = 'fb0aebbd3d5b858c6024745659c9f4211d186589';
    const codeLink =
      `https://api.bitbucket.org/2.0/repositories/workspace/repo/diff/workspace/repo:${headSha}..${baseSha}` +
      '?path=src/app.ts';
    const urls: string[] = [];
    installFetch((url) => {
      urls.push(url);
      return jsonResponse({
        values: [
          comment({
            id: 201,
            content: { raw: 'Historical inline comment' },
            links: { code: { href: codeLink } },
            inline: { path: 'src/app.ts', to: 2, outdated: true },
          }),
        ],
      });
    });

    const [thread] = await provider.listAllThreads(ref);

    expect(urls).toEqual([
      'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments?pagelen=100',
    ]);
    expect(thread.outdated).toBe(true);
    expect(thread.position).toMatchObject({ baseSha, headSha, startSha: baseSha, newLine: 2 });
    expect(thread.threadContext).toBeUndefined();
  });

  it('matches an abbreviated inline code link to the source and destination of the current PR', async () => {
    const source = 'fb0aebbd3d5b858c6024745659c9f4211d186589';
    const destination = '0731551ad42031e97ee04a34c7fe40e3bd906833';
    const href =
      'https://api.bitbucket.org/2.0/repositories/workspace/repo/diff/fb0aebbd3d5b..0731551ad420?path=values.yaml';
    installFetch((url) =>
      url.includes('/comments')
        ? jsonResponse({
            values: [comment({ inline: { path: 'values.yaml', to: 210 }, links: { code: { href } } })],
          })
        : jsonResponse(
            pullRequest({ source: { commit: { hash: source } }, destination: { commit: { hash: destination } } }),
          ),
    );

    const { diffRefs } = await provider.getTargetSnapshot(ref);
    const [thread] = await provider.listAllThreads(ref);

    expect(thread.position).toMatchObject({
      newLine: 210,
      headSha: diffRefs.headSha.slice(0, 12),
      baseSha: diffRefs.baseSha.slice(0, 12),
      startSha: diffRefs.startSha.slice(0, 12),
    });
  });

  it('does not follow code links outside the configured Bitbucket API repository', async () => {
    const urls: string[] = [];
    installFetch((url) => {
      urls.push(url);
      return jsonResponse({
        values: [
          comment({
            id: 202,
            content: { raw: 'Inline comment with an unsafe link' },
            links: {
              code: {
                href: 'https://example.com/2.0/repositories/workspace/repo/diff/aaaaaaa..bbbbbbb?path=src/app.ts',
              },
            },
            inline: { path: 'src/app.ts', to: 2 },
          }),
        ],
      });
    });

    const [thread] = await provider.listAllThreads(ref);

    expect(urls).toEqual([
      'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments?pagelen=100',
    ]);
    expect(thread.position?.headSha).toBeUndefined();
    expect(thread.threadContext).toBeUndefined();
  });

  it('maps valid Bitbucket code spans and ignores incomplete or non-increasing starts', async () => {
    installFetch(() =>
      jsonResponse({
        values: [
          comment({
            id: 110,
            inline: { path: 'src/range.ts', from: 8, to: 12, start_from: 5, start_to: 9 },
          }),
          comment({
            id: 111,
            inline: { path: 'src/incomplete.ts', start_from: 5, start_to: 9 },
          }),
          comment({
            id: 112,
            inline: { path: 'src/single-line.ts', from: 5, to: 9, start_from: 5, start_to: 9 },
          }),
        ],
      }),
    );

    const threads = await provider.listAllThreads(ref);

    expect(threads.map((thread) => thread.position)).toEqual([
      {
        filePath: 'src/range.ts',
        oldStartLine: 5,
        newStartLine: 9,
        oldLine: 8,
        newLine: 12,
        oldPath: 'src/range.ts',
        newPath: 'src/range.ts',
      },
      {
        filePath: 'src/incomplete.ts',
        oldLine: undefined,
        newLine: undefined,
        oldPath: 'src/incomplete.ts',
        newPath: 'src/incomplete.ts',
      },
      {
        filePath: 'src/single-line.ts',
        oldLine: 5,
        newLine: 9,
        oldPath: 'src/single-line.ts',
        newPath: 'src/single-line.ts',
      },
    ]);
  });

  it('keeps nested replies in API order across pages under their original thread', async () => {
    const next = 'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/comments?page=2';
    installFetch((url) =>
      url === next
        ? jsonResponse({
            values: [
              comment({ id: 104, parent: { id: 102 } }),
              comment({ id: 105, parent: { id: 100 } }),
              comment({ id: 106, parent: { id: 104 } }),
              comment({ id: 107, parent: { id: 108 } }),
              comment({ id: 108, parent: { id: 107 } }),
            ],
          })
        : jsonResponse({
            values: [
              comment({ id: 100, resolution: { id: 1 } }),
              comment({ id: 101 }),
              comment({ id: 102, parent: { id: 100 } }),
              comment({ id: 103, parent: { id: 101 } }),
            ],
            next,
          }),
    );

    const threads = await provider.listAllThreads(ref);
    expect(threads.map((thread) => thread.comments.map(({ id }) => id))).toEqual([
      ['100', '102', '104', '105', '106'],
      ['101', '103'],
    ]);
    expect(threads[0].resolved).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retains a visible follow-up through a deleted reply without exporting the deleted text', async () => {
    installFetch(() =>
      jsonResponse({
        values: [
          comment({ id: 100 }),
          comment({ id: 101, parent: { id: 100 }, deleted: true }),
          comment({ id: 102, parent: { id: 101 } }),
        ],
      }),
    );

    const [thread] = await provider.listAllThreads(ref);
    expect(thread.comments.map(({ id }) => id)).toEqual(['100', '102']);
  });

  it('loads open and resolved tasks with optional comment references across pages', async () => {
    const path = 'https://api.bitbucket.org/2.0/repositories/workspace/repo/pullrequests/42/tasks';
    const next = `${path}?page=2`;
    installFetch((url) => {
      if (url === next) return jsonResponse({ values: [{ id: 12, state: 'RESOLVED', content: { raw: 'Done' } }] });
      expect(url).toBe(`${path}?pagelen=100`);
      return jsonResponse({
        values: [{ id: 11, state: 'UNRESOLVED', content: { raw: 'Check **this**' }, comment: { id: 104 } }],
        next,
      });
    });

    await expect(provider.listTasks(ref)).resolves.toEqual([
      { id: '11', body: 'Check **this**', resolved: false, commentId: '104' },
      { id: '12', body: 'Done', resolved: true },
    ]);
  });

  it('keeps task status when Bitbucket omits optional details', async () => {
    installFetch(() => jsonResponse({ values: [{ state: 'UNRESOLVED', comment: { type: 'pullrequest_comment' } }] }));
    await expect(provider.listTasks(ref)).resolves.toEqual([{ body: '', resolved: false }]);
  });

  it('excludes deleted comments and orphan replies', async () => {
    installFetch(() =>
      jsonResponse({
        values: [
          comment({ id: 200, content: { raw: 'Visible parent' } }),
          comment({ id: 201, content: { raw: 'Deleted parent' }, deleted: true }),
          comment({ id: 202, content: { raw: 'Reply to deleted parent' }, parent: { id: 201 } }),
          comment({ id: 203, content: { raw: 'Orphan reply' }, parent: { id: 999 } }),
          comment({ id: 204, content: { raw: 'Deleted reply' }, parent: { id: 200 }, deleted: true }),
        ],
      }),
    );

    const threads = await provider.listAllThreads(ref);

    expect(threads).toHaveLength(1);
    expect(threads[0].threadId).toBe('200');
    expect(threads[0].comments.map((comment) => comment.id)).toEqual(['200']);
  });

  it('excludes pending comments and replies', async () => {
    installFetch(() =>
      jsonResponse({
        values: [
          comment({ id: 210, content: { raw: 'Visible parent' } }),
          comment({ id: 211, content: { raw: 'Pending parent' }, pending: true }),
          comment({ id: 212, content: { raw: 'Reply to pending parent' }, parent: { id: 211 } }),
          comment({ id: 213, content: { raw: 'Pending reply' }, parent: { id: 210 }, pending: true }),
          comment({ id: 214, content: { raw: 'Visible reply' }, parent: { id: 210 } }),
        ],
      }),
    );

    const threads = await provider.listAllThreads(ref);

    expect(threads).toHaveLength(1);
    expect(threads[0].threadId).toBe('210');
    expect(threads[0].comments.map((comment) => comment.id)).toEqual(['210', '214']);
  });

  it('uses only top-level resolution for resolved state and lists unresolved threads', async () => {
    installFetch(() =>
      jsonResponse({
        values: [
          comment({ id: 300, content: { raw: 'Parent stays unresolved' } }),
          comment({
            id: 301,
            content: { raw: 'Reply resolution is ignored' },
            parent: { id: 300 },
            resolution: { id: 1 },
          }),
          comment({ id: 302, content: { raw: 'Parent is resolved' }, resolution: { id: 2 } }),
        ],
      }),
    );

    const allThreads = await provider.listAllThreads(ref);
    const unresolved = await provider.listUnresolvedThreads(ref);

    expect(allThreads.map((thread) => [thread.threadId, thread.resolved])).toEqual([
      ['300', false],
      ['302', true],
    ]);
    expect(unresolved.map((thread) => thread.threadId)).toEqual(['300']);
  });

  it('marks revpack marker comments as bot-origin and falls back across author fields', async () => {
    installFetch(() =>
      jsonResponse({
        values: [
          comment({
            id: 500,
            content: { raw: '<!-- revpack:finding -->\nManaged finding' },
            user: { display_name: 'Revpack Automation', nickname: null, account_id: 'automation-id' },
          }),
        ],
      }),
    );

    const threads = await provider.listAllThreads(ref);

    expect(threads[0].comments[0]).toMatchObject({
      id: '500',
      body: '<!-- revpack:finding -->\nManaged finding',
      author: 'Revpack Automation',
      origin: 'bot',
    });
  });

  it('marks visible revpack footers as bot-origin for Bitbucket-compatible markdown', async () => {
    installFetch(() =>
      jsonResponse({
        values: [
          comment({
            id: 501,
            content: {
              raw: 'Managed finding\n\n###### 🤖 Generated by [revpack](https://github.com/stefanvictora/revpack)',
            },
            user: { display_name: 'Stefan Victora', nickname: null, account_id: 'human-user' },
          }),
          comment({
            id: 502,
            content: { raw: 'Review body discussing the `AI-generated via [revpack]` footer.' },
            user: { display_name: 'Stefan Victora', nickname: null, account_id: 'human-user' },
          }),
          comment({
            id: 503,
            content: {
              raw: 'Generated reply\n\n###### 🤖 AI-generated via [revpack](https://github.com/stefanvictora/revpack)\n',
            },
            user: { display_name: 'Stefan Victora', nickname: null, account_id: 'human-user' },
          }),
          comment({
            id: 504,
            content: {
              raw: 'Direct reply\n\n###### Published via [revpack](https://github.com/stefanvictora/revpack)\n',
            },
            user: { display_name: 'Stefan Victora', nickname: null, account_id: 'human-user' },
          }),
        ],
      }),
    );

    const threads = await provider.listAllThreads(ref);

    expect(threads.map((thread) => thread.comments[0].origin)).toEqual(['bot', 'human', 'bot', 'bot']);
  });

  it('allows a trailing zero-width non-joiner but no visible text after a revpack footer', async () => {
    const body =
      'Generated reply\n\n###### 🤖 AI-generated via [revpack](https://github.com/stefanvictora/revpack) · Model: Haiku 5.5\n\n\u200C';
    const user = { display_name: 'Stefan Victora', nickname: null, account_id: 'human-user' };
    installFetch(() =>
      jsonResponse({
        values: [
          comment({ id: 505, content: { raw: body }, user }),
          comment({ id: 506, content: { raw: `${body}\nFollow-up` }, user }),
        ],
      }),
    );

    const threads = await provider.listAllThreads(ref);

    expect(threads[0].comments[0]).toMatchObject({ body, origin: 'bot' });
    expect(threads[1].comments[0].origin).toBe('human');
  });
});

describe('BitbucketCloudProvider errors and clone URLs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses HTTPS and SSH Bitbucket Cloud clone URLs', () => {
    expect(new BitbucketCloudProvider('email', 'token').getCloneUrl('workspace/repo')).toBe(
      'https://bitbucket.org/workspace/repo.git',
    );
    expect(new BitbucketCloudProvider('email', 'token', { sshClone: true }).getCloneUrl('workspace/repo')).toBe(
      'git@bitbucket.org:workspace/repo.git',
    );
  });

  it('throws actionable authentication and not-found errors without leaking credentials', async () => {
    const provider = new BitbucketCloudProvider('secret-email@example.com', 'secret-token');
    installFetch(() => jsonResponse({ error: { message: 'denied' } }, { status: 401, statusText: 'Unauthorized' }));

    await expect(provider.getTargetSnapshot(ref)).rejects.toThrow(AuthenticationError);
    await expect(provider.getTargetSnapshot(ref)).rejects.not.toThrow('secret-token');

    installFetch(() => jsonResponse({ error: { message: 'forbidden' } }, { status: 403, statusText: 'Forbidden' }));

    await expect(provider.getTargetSnapshot(ref)).rejects.toThrow(ProviderError);
    await expect(provider.getTargetSnapshot(ref)).rejects.toThrow('repository permissions and token scopes');

    installFetch(() => jsonResponse({ error: { message: 'missing' } }, { status: 404, statusText: 'Not Found' }));

    await expect(provider.getTargetSnapshot(ref)).rejects.toThrow('resource not found or inaccessible');
    await expect(provider.getTargetSnapshot(ref)).rejects.toThrow('comment id');
    await expect(provider.getTargetSnapshot(ref)).rejects.not.toThrow('secret-email@example.com');
  });

  it('throws actionable invalid-anchor errors without leaking credentials', async () => {
    const provider = new BitbucketCloudProvider('secret-email@example.com', 'secret-token');
    installFetch(() =>
      jsonResponse(
        { error: { message: 'invalid anchor for secret-email@example.com with secret-token' } },
        { status: 400, statusText: 'Bad Request' },
      ),
    );

    const publish = provider.createThread(ref, 'body', {
      oldPath: 'src/old.ts',
      newPath: 'src/new.ts',
      newLine: 99,
    });

    await expect(publish).rejects.toThrow('inline anchors');
    await expect(publish).rejects.not.toThrow('secret-email@example.com');
    await expect(publish).rejects.not.toThrow('secret-token');
  });

  it('identifies a rejected resolve request and preserves the redacted Bitbucket response', async () => {
    const provider = new BitbucketCloudProvider('secret-email@example.com', 'secret-token');
    installFetch(() => new Response('Bad Request: secret-token', { status: 400 }));

    const resolve = provider.resolveThread(ref, '100');

    await expect(resolve).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('rejected the request to resolve the thread (400). Bad Request'),
    });
    await expect(resolve).rejects.not.toThrow('inline anchors');
    await expect(resolve).rejects.not.toThrow('secret-token');
  });

  it('redacts credentials from generic provider errors', async () => {
    const provider = new BitbucketCloudProvider('secret-email@example.com', 'secret-token');
    const basicToken = Buffer.from('secret-email@example.com:secret-token', 'utf8').toString('base64');
    installFetch(() =>
      jsonResponse(
        { error: { message: `server echoed secret-email@example.com, secret-token, and ${basicToken}` } },
        { status: 500, statusText: 'Server Error' },
      ),
    );

    const publish = provider.createNote(ref, 'body');

    await expect(publish).rejects.toThrow('[REDACTED_EMAIL]');
    await expect(publish).rejects.toThrow('[REDACTED_TOKEN]');
    await expect(publish).rejects.toThrow('[REDACTED_BASIC_AUTH]');
    await expect(publish).rejects.not.toThrow('secret-email@example.com');
    await expect(publish).rejects.not.toThrow('secret-token');
    await expect(publish).rejects.not.toThrow(basicToken);
  });

  it('redacts credentials from network error causes', async () => {
    const provider = new BitbucketCloudProvider('secret-email@example.com', 'secret-token');
    const basicToken = Buffer.from('secret-email@example.com:secret-token', 'utf8').toString('base64');
    const networkError = Object.assign(new Error(`outer ${basicToken}`), {
      cause: new Error(`inner secret-email@example.com secret-token ${basicToken}`),
    });
    installFetch(() => Promise.reject(networkError));

    const createNote = provider.createNote(ref, 'body');
    await expect(createNote).rejects.toThrow('[REDACTED_BASIC_AUTH]');
    await expect(createNote).rejects.toThrow('[REDACTED_EMAIL]');
    await expect(createNote).rejects.toThrow('[REDACTED_TOKEN]');
    await expect(createNote).rejects.not.toThrow(basicToken);
    await expect(createNote).rejects.not.toThrow('secret-email@example.com');
    await expect(createNote).rejects.not.toThrow('secret-token');

    const listTargets = provider.listOpenReviewTargets('workspace/repo');
    await expect(listTargets).rejects.not.toThrow(basicToken);
    await expect(listTargets).rejects.not.toThrow('secret-email@example.com');
    await expect(listTargets).rejects.not.toThrow('secret-token');
  });
});
