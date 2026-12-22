import type { Command } from 'commander';
import * as fs from 'node:fs/promises';
import chalk from 'chalk';
import { WorkspaceManager } from '../../workspace/workspace-manager.js';
import { discardPrompt } from '../confirm-discard.js';
import { handleError } from '../helpers.js';
import { formatGuidanceLine } from '../output.js';

export function registerCleanCommand(program: Command): void {
  program
    .command('clean')
    .description('Delete the local .revpack/ bundle')
    .option('--discard-outputs', 'Delete pending drafts without asking')
    .action(async (opts: { discardOutputs?: boolean }) => {
      try {
        const workspace = new WorkspaceManager(process.cwd());
        const bundleExists = await fs
          .access(workspace.bundlePath)
          .then(() => true)
          .catch(() => false);

        if (bundleExists) {
          await workspace.removeBundle({ ...opts, confirmDiscard: discardPrompt() });
          console.log(chalk.green('✓ Removed .revpack/'));
        } else {
          console.log(chalk.dim('Nothing to clean — .revpack/ does not exist.'));
        }
        console.log('');
        console.log(
          chalk.dim('.revpack/ is disposable local state. This does not affect the MR/PR or published comments.'),
        );
        console.log(formatGuidanceLine('Next:'));
        console.log(formatGuidanceLine('  revpack prepare'));
      } catch (err) {
        handleError(err);
      }
    });
}
