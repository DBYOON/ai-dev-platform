import { expect, it } from 'vitest';
import { descriptionText } from './jira.ts';
it('Jira 설명의 문단과 목록, 줄바꿈 및 링크를 텍스트로 보존한다', () => {
  const text = (text: string) => ({ type: 'text', text });
  const paragraph = (value: string) => ({ type: 'paragraph', content: [text(value)] });
  expect(
    descriptionText({
      type: 'doc',
      content: [
        paragraph('요구사항'),
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [paragraph('첫째')] },
            { type: 'listItem', content: [paragraph('둘째')] },
          ],
        },
        {
          type: 'paragraph',
          content: [
            text('참고'),
            { type: 'hardBreak' },
            { ...text('문서'), marks: [{ type: 'link', attrs: { href: 'https://example.org' } }] },
          ],
        },
      ],
    }),
  ).toBe('요구사항\n• 첫째\n• 둘째\n참고\n문서 (https://example.org)');
});
