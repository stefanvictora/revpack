import {
  runGuidedPublish,
  type GuidedPublishModel,
  type PublishTerminalInput,
} from '../../src/cli/commands/publish-tui.js';
import { writeFileSync } from 'node:fs';
import { renderGif } from './render.mjs';
import stringWidth from 'string-width';
import { stripVTControlCharacters as strip } from 'node:util';
import chalk from 'chalk';
import assert from 'node:assert/strict';

chalk.level = 3;
const generation = { model: 'demo-model' };
const file = 'cart.ts';
const model: GuidedPublishModel = {
  provider: 'bitbucket-cloud',
  findings: [
    {
      index: 0,
      value: {
        oldPath: file,
        newPath: file,
        newLine: 42,
        severity: 'high',
        category: 'correctness',
        generation,
        body: '**Double discount**\n\n`subtotal` already includes the discount. A $10 coupon takes $20 off.\n\nReturn `subtotal + tax` here.',
      },
    },
    {
      index: 1,
      value: {
        oldPath: 'test.ts',
        newPath: 'test.ts',
        newLine: 18,
        severity: 'low',
        category: 'testing',
        generation,
        body: '**Missing edge case**\n\nAdd a case where the coupon covers the entire order.',
      },
    },
  ],
  findingContexts: new Map([
    [
      0,
      [
        '      40 │ const subtotal = price - coupon;',
        '      41 │ const tax = taxFor(subtotal);',
        '+ |   42 │ return subtotal + tax - coupon;',
      ].join('\n'),
    ],
    [1, ['      17 │ const cart = makeCart(50);', '+ |   18 │ expect(total(cart, 10)).toBe(40);'].join('\n')],
  ]),
  replies: [{ index: 0, value: { threadId: 'T-003', body: 'The total stays at zero.', resolve: true, generation } }],
  replyContexts: new Map([
    [
      0,
      {
        provider: 'bitbucket-cloud',
        targetRef: {
          provider: 'bitbucket-cloud',
          repository: 'example/cart',
          targetType: 'pull_request',
          targetId: '42',
        },
        threadId: '701',
        resolved: false,
        resolvable: true,
        position: { filePath: file, newLine: 27 },
        comments: [
          {
            id: '702',
            origin: 'human',
            system: false,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:00:00Z',
            author: 'maya',
            body: 'What if the coupon is worth more than the cart?',
          },
        ],
      },
    ],
  ]),
  summary: { state: 'pending', content: '## Cart discounts\n\nApply coupons before calculating tax.' },
  note: { content: '' },
  checkpoint: { state: 'outdated', targetHeadSha: '124abcd' },
  saveBody: async (kind, index, body) => {
    assert.equal(kind, 'reply');
    assert.equal(index, 0);
    assert.ok(body.endsWith('Added a regression test.'));
  },
};

// Input followed by the time the resulting frame stays visible, in milliseconds.
const steps: [PublishTerminalInput | null, number][] = [
  [null, 5500],
  ['down', 2600],
  ['space', 1600],
  ['down', 3400],
  ['edit', 1500],
  ...Array.from(' Added a regression test.', (text, n): [PublishTerminalInput, number] => [
    { kind: 'text', text },
    text === '.' ? 2000 : text === ' ' ? 150 : [80, 70, 100, 80, 110][n % 5],
  ]),
  ['save', 1900],
  ['toggle-resolve', 3500],
  ['enter', 3400],
  ['escape', 1100],
];

const frames: { text: string; delay: number }[] = [];
const cols = 102;
const rows = 20;
const result = await runGuidedPublish(model, {
  interactive: true,
  dimensions: () => ({ columns: cols, rows }),
  start() {},
  stop() {},
  writeFrame(text) {
    frames.push({ text, delay: steps[frames.length][1] });
  },
  async readKey() {
    return steps[frames.length]?.[0] ?? 'escape';
  },
});
assert.equal(result, null);
assert.equal(frames.length, steps.length);
assert.match(strip(frames[0]!.text), /\[ \] Mark 124abcd as reviewed/);
assert.match(strip(frames.at(-4)!.text), /T-003 .*\+resolve/);
assert.doesNotMatch(strip(frames.at(-3)!.text), /\+resolve/);
assert.match(strip(frames.at(-3)!.text), /reply only/);
assert.match(strip(frames.at(-2)!.text), /Resolve after replying: 0 of 1/);
for (const frame of frames) {
  const lines = strip(frame.text).split('\n');
  assert.ok(lines.length <= rows, 'Demo exceeds terminal height');
  for (const line of lines) assert.ok(stringWidth(line) <= cols, 'Demo exceeds terminal width: ' + line);
}
const gif = renderGif(frames, cols, rows);
writeFileSync(new URL('../../docs/assets/guided-publish.gif', import.meta.url), gif);
console.log(`Rendered ${frames.length} frames (${gif.length} bytes) to docs/assets/guided-publish.gif`);
