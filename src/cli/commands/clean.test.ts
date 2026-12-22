import { Command } from 'commander';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
