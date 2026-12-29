import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { verify, planSchema, targetPreview } from './verification.ts';
import type { AddressInfo } from 'node:net';

// 테스트 페이지 하나에서 기존 결함과 수정 후 동작을 각각 재현합니다.
it('같은 영역을 검증해 이전 필터 실패와 이후 통과를 기기별로 구분한다', async () => {
  const server = createServer((req, res) => {
    const fixed = req.url === '/after';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(
      '<div style="height:130vh"></div><main><button onclick="' +
        (fixed ? "document.querySelector('aside').hidden=true" : 'void 0') +
        '">완료</button><p>샘플 A</p><aside>샘플 B</aside></main>',
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const plan = planSchema.parse({
      kind: 'screen',
      area: 'main',
      base: 'sample',
      title: '완료만 표시',
      url: host + '/after',
      baseline: host + '/before',
      steps: [
        { action: 'click', target: 'button', value: '' },
        { action: 'visible', target: '문구:샘플 A', value: '' },
        { action: 'absent', target: '문구:샘플 B', value: '' },
      ],
    });
    const { run, images } = await verify(plan);
    expect(run.views.map((v) => [v.side, v.status])).toEqual([
      ['AS-IS', '실패'],
      ['AS-IS', '실패'],
      ['TO-BE', '통과'],
      ['TO-BE', '통과'],
    ]);
    expect(images).toHaveLength(4);
    for (const image of images) expect(image.bytes.readUInt32BE(20)).toBeLessThan(500);
    // 기본 입력 화면은 CSS 없이 표시 문구만 전송해도 같은 영역을 캡처해야 합니다.
    const automatic = await verify(
      planSchema.parse({
        ...plan,
        baseline: undefined,
        area: undefined,
        steps: [{ action: 'click', target: '문구:완료', value: '' }, ...plan.steps.slice(1)],
      }),
    );
    expect(automatic.run.views.map((view) => view.status)).toEqual(['통과', '통과']);
    expect(automatic.images).toHaveLength(2);
    for (const image of automatic.images) expect(image.bytes.readUInt32BE(20)).toBeLessThan(500);
    const unavailable = await verify({
      ...plan,
      kind: 'api',
      baseline: undefined,
      url: 'http://127.0.0.1:1',
    });
    expect(unavailable.run.views.map((v) => v.status)).toEqual(['검증 불가']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 45000);

// 한 페이지의 본문과 버튼에 같은 문구를 둬 사용자 보고 사례를 재현합니다.
it('미리보기에서 선택한 대상과 중복 문구의 표시를 확인한다', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/items') {
      res.setHeader('Content-Type', 'application/json');
      res.end('{"total":1}');
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<main><p>필터</p><button onclick="this.setAttribute('aria-pressed','true');fetch('/items').then(()=>document.querySelector('section').hidden=false)">필터</button>
      <section id="results" hidden><span class="title" style="font-size:18px">결과 A<i aria-hidden="true">↗</i></span></section></main>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  try {
    const preview = await targetPreview(url, 0, ['문구:필터']);
    expect(preview.image.length).toBeGreaterThan(100);
    expect(preview.elements.some((e) => e.selector === '#results')).toBe(true);
    const sample = preview.elements.find((e) => e.label.startsWith('span · 결과 A'))!;
    const plan = planSchema.parse({
      title: '필터 결과',
      base: 'sample',
      kind: 'screen',
      url,
      steps: [
        { action: 'visible', target: '문구:필터', value: '' },
        { action: 'click', target: '문구:필터', value: '' },
        { action: 'visible', target: sample.selector, value: '' },
      ],
    });
    const { run, images } = await verify(plan);
    for (const view of run.views) {
      expect(view.rows.map((r) => r.status)).toEqual(['통과', '통과', '통과']);
      expect(view.rows[0]?.actual).toBe('표시 2개');
      expect(view.image).toBeTruthy();
    }
    expect(images).toHaveLength(2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 45000);
