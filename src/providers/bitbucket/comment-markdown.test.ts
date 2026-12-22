import { describe, expect, it } from 'vitest';
import { bitbucketCommentContent } from './comment-markdown.js';

describe('Bitbucket comment Markdown', () => {
  it.each(['-', '*', '+', '1.', '12.'])('separates a list starting with %s exactly once', (marker) => {
    const body = `Changes\n${marker} First\n    - Nested\n    Continued\n${marker} Second\n`;
    const expected = body.replace('Changes\n', 'Changes\n\n');
    expect(bitbucketCommentContent(body).raw).toBe(expected);
    expect(bitbucketCommentContent(expected).raw).toBe(expected);
  });

  it('preserves local line endings, whitespace and the attribution footer', () => {
    const body = 'Changes  \r\n-\tOne\r\n- Two\n\nNext\n1. Check\n\n###### 🤖 AI-generated via revpack';
    expect(bitbucketCommentContent(body).raw).toBe(
      'Changes  \r\n\r\n-\tOne\r\n- Two\n\nNext\n\n1. Check\n\n###### 🤖 AI-generated via revpack',
    );
  });

  it('recognizes another paragraph after a whitespace-only line and inline Markdown', () => {
    const intro = '- First\n  \n~5 examples of ```inline code```';
    const item = '*  ***Very important***';
    expect(bitbucketCommentContent(`${intro}\n${item}`).raw).toBe(`${intro}\n\n${item}`);
  });

  it.each([
    '- First\nlazy continuation\n- Second',
    'Intro\n \t\n+ First\n+ Second',
    'Quoted\n> Text\n> - Item',
    'Code\n    - indented\n\t* indented',
    'Text\n  - Nested\n- Sibling',
    'Rules\n- --\n\nMore\n* * *  ',
    'Text\n-no space\n+123\n*emphasis*\n1.2.3\n2) Text\n-  ',
    '```suggestion\nconst diff = a\n- b;\n```',
    '~~~diff\ntext\n+ added\n- removed',
  ])('preserves existing formatting in %j', (body) => {
    expect(bitbucketCommentContent(body).raw).toBe(body);
  });

  it('resumes after a matching fence and ignores shorter or mismatched fences inside it', () => {
    const code = '   ````md\n```\nExample\n- Literal\n~~~\n````js\nExample\n- Literal\n`````  ';
    expect(bitbucketCommentContent(`${code}\n\nResult\n- Fixed`).raw).toBe(`${code}\n\nResult\n\n- Fixed`);
  });
});
