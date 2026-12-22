import { Command } from 'commander';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { registerCleanCommand } from './clean.js';

vi.mock('../helpers.js', () => ({
  handleError: (error: unknown) => {
    throw error;
  },
}));

it('lists pending files and protects even an incomplete bundle until explicitly discarded', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'revpack-clean-'));
  const outputs = join(dir, '.revpack', 'outputs');
  try {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([]) as typeof process.stdin);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await fs.mkdir(outputs, { recursive: true });
    await fs.writeFile(join(outputs, 'replies.json'), '[unfinished');
    await fs.writeFile(join(outputs, 'new-findings.json'), '[{}]');
    await fs.writeFile(join(outputs, 'note.md'), '[]');
    await fs.writeFile(join(outputs, 'summary.md'), 'Draft');
    const program = new Command();
    registerCleanCommand(program);
    await expect(program.parseAsync(['clean'], { from: 'user' })).rejects.toThrow(
      'replies.json, new-findings.json, summary.md, note.md',
    );
    expect(await fs.readFile(join(outputs, 'summary.md'), 'utf8')).toBe('Draft');
    await program.parseAsync(['clean', '--discard-outputs'], { from: 'user' });
    await expect(fs.stat(join(dir, '.revpack'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('asks before removing pending drafts in a terminal and defaults to keeping them', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'revpack-clean-'));
  const outputs = join(dir, '.revpack', 'outputs');
  try {
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const input = vi.spyOn(process, 'stdin', 'get');
    const output = Object.assign(new PassThrough(), { isTTY: true });
    vi.spyOn(process, 'stdout', 'get').mockReturnValue(output as unknown as typeof process.stdout);
    await fs.mkdir(outputs, { recursive: true });
    await fs.writeFile(join(outputs, 'replies.json'), '[{"body":"Private draft"}]');
    await fs.writeFile(join(outputs, 'new-findings.json'), '[{},{}]');
    await fs.writeFile(join(outputs, 'summary.md'), 'Private draft');
    const clean = (answer: string) => {
      input.mockReturnValue(Object.assign(Readable.from([answer]), { isTTY: true }) as typeof process.stdin);
      const program = new Command();
      registerCleanCommand(program);
      return program.parseAsync(['clean'], { from: 'user' });
    };

    for (const answer of ['\n', 'not yes\n', 'yes please\n', '\x04']) {
      await expect(clean(answer)).rejects.toThrow('Cancelled');
    }
    expect(output.read().toString()).toContain('[y/N]');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('unpublished drafts'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('(1 reply)'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('(2 findings)'));
    expect(log).toHaveBeenCalledWith('  summary.md');
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Private draft'));
    expect(await fs.readFile(join(outputs, 'summary.md'), 'utf8')).toBe('Private draft');

    await fs.writeFile(join(outputs, 'replies.json'), '[{},{}]');
    await fs.writeFile(join(outputs, 'new-findings.json'), '[{}]');
    await clean(' YES \n');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('(2 replies)'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('(1 finding)'));
    await expect(fs.stat(join(dir, '.revpack'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
