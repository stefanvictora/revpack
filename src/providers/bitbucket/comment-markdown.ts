const listItem = /^(?:[-+*]|\d+\.)[ \t]+\S/;
const thematicBreak = /^([-*])(?:[ \t]*\1){2,}\s*$/;

// Bitbucket's Markdown renderer needs a blank line between prose and a list (BCLOUD-21100).
export function bitbucketCommentContent(body: string): { raw: string } {
  const lines = body.split('\n');
  let fence: string | undefined;
  let block: 'prose' | 'list' | undefined;

  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
      continue;
    }
    if (marker || !line.trim()) {
      fence = marker;
      block = undefined;
      continue;
    }

    // Keep continuations and nested items together until the next block.
    if (block === 'list') continue;
    if (listItem.test(line) && !thematicBreak.test(line)) {
      if (block === 'prose') {
        const newline = lines[index - 1].endsWith('\r') ? '\r\n' : '\n';
        lines[index] = newline + line;
      }
      block = 'list';
    } else {
      block = /^[\s>]/.test(line) ? undefined : 'prose';
    }
  }
  return { raw: lines.join('\n') };
}
