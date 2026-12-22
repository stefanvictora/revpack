import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { BitbucketCloudProvider } from '../providers/bitbucket/bitbucket-cloud-provider.js';
import { ReviewOrchestrator } from './orchestrator.js';

it.skipIf(process.env.REVPACK_MUTATION_TEST === '1')(
  'uses the Bitbucket merge base for current and historical thread excerpts in a shallow clone',
  async () => {
    const repo = mkdtempSync(join(tmpdir(), 'revpack-bitbucket-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    const commit = (file: string, value: string, message: string) => {
      writeFileSync(join(repo, file), value + '\n');
      git('add', file);
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };

    try {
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
      git('clone', '-q', '--depth=1', '--branch=feature', pathToFileURL(repo).href, 'checkout');
      const workingDir = join(repo, 'checkout');
      const provider = new BitbucketCloudProvider('local@example.com', 'unused');
      const ref = provider.resolveTarget('workspace/repo#42');
      const date = '2026-01-01T00:00:00Z';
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

      const orchestrator = new ReviewOrchestrator({ provider, workingDir });
      const { bundle } = await orchestrator.prepare(ref.targetId, ref.repository);
      const read = (file: string) => readFileSync(join(workingDir, '.revpack', file), 'utf8');
      expect(bundle.diffs.map((file) => file.newPath)).toEqual(['config', 'extra']);
      expect(read('threads/T-001.md')).toContain('+ |    1 │ changed');
      expect(read('threads/T-002.md')).toContain('+ |    1 │ changed');
      expect(read('threads/T-003.md')).toContain('Thread Context unavailable');
      expect(read('commits.md')).toContain('First feature commit');
      expect(read('commits.md')).toContain('Second feature commit');
      expect(read('commits.md')).not.toContain('Unrelated change');
    } finally {
      vi.unstubAllGlobals();
      rmSync(repo, { recursive: true, force: true });
    }
  },
  20000,
);
