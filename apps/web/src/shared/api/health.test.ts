import { afterEach, expect, it, vi } from 'vitest';
import { checkHealth } from './health';
afterEach(() => vi.unstubAllGlobals());
it('정상 응답을 읽는다', async () => {
  const data = { status: 'ok', service: 'ai-dashboard', version: 'v1' };
  vi.stubGlobal('fetch', async () => Response.json(data));
  expect(await checkHealth(new AbortController().signal)).toEqual(data);
});
it('서버 오류를 전달한다', async () => {
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  await expect(checkHealth(new AbortController().signal)).rejects.toThrow('503');
});
it('응답 형식이 다르면 연결 성공으로 처리하지 않는다', async () => {
  vi.stubGlobal('fetch', async () => Response.json({}));
  await expect(checkHealth(new AbortController().signal)).rejects.toThrow();
});
