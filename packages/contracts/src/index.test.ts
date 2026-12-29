import { expect, it } from 'vitest';
import { portsSchema } from './index.ts';
it('기본 포트와 사용자 설정을 숫자로 변환한다', () => {
  expect(portsSchema.parse({})).toEqual({ WEB_PORT: 5173, API_PORT: 4000 });
  expect(portsSchema.parse({ WEB_PORT: '8080' }).WEB_PORT).toBe(8080);
});
it.each(['0', '65536', '5173', '4000.1', 'abc'])('잘못된 API 포트 %s를 거부한다', (API_PORT) => {
  expect(portsSchema.safeParse({ API_PORT }).success).toBe(false);
});
