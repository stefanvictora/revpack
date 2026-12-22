import { createInterface } from 'node:readline';
import type { RemoveBundleOptions } from '../workspace/workspace-manager.js';

export function discardPrompt(): RemoveBundleOptions['confirmDiscard'] {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;

  return async (pending) => {
    console.log('Removing .revpack/ will delete these unpublished drafts.');
    for (const { name, count } of pending) {
      if (count === undefined) {
        console.log(`  ${name}`);
        continue;
      }
      const kind = name === 'replies.json' ? (count === 1 ? 'reply' : 'replies') : count === 1 ? 'finding' : 'findings';
      console.log(`  ${name} (${count} ${kind})`);
    }

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      rl.setPrompt('Discard these drafts and remove .revpack/? [y/N] ');
      rl.prompt();
      for await (const answer of rl) return /^(y|yes)$/i.test(answer.trim());
      console.log();
      return false;
    } finally {
      rl.close();
    }
  };
}
