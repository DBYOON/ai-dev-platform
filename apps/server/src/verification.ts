import { randomUUID } from 'node:crypto';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Locator,
} from 'playwright-core';
import {
  verificationStep,
  type VerificationStep,
  type VerificationPreview,
  type VerificationRow,
  type VerificationView,
  type VerificationRun,
} from '@ai/contracts';
import { z } from 'zod';

export const planSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(300),
    url: z.url().max(2048),
    baseline: z.url().max(2048).optional(),
    base: z.string().min(1),
    kind: z.enum(['screen', 'api']),
    area: z.string().trim().max(300).default(''),
    steps: z.array(verificationStep).max(12),
    status: z.number().int().min(100).max(599).default(200),
  })
  .superRefine((plan, ctx) => {
    if (plan.kind === 'screen' && !plan.steps.some((s) => s.action !== 'click'))
      ctx.addIssue({ code: 'custom', message: '표시 또는 숨김 조건을 지정하세요.' });
    if (plan.kind === 'api' && plan.steps.length)
      ctx.addIssue({ code: 'custom', message: 'API 조회에는 화면 단계가 필요하지 않습니다.' });
  });
type Plan = z.infer<typeof planSchema>;
export function allowedPreview(raw: string, hosts: string[]) {
  const u = new URL(raw);
  return (
    u.protocol === 'http:' &&
    ['localhost', '127.0.0.1'].includes(u.hostname) &&
    !!u.port &&
    !u.username &&
    !u.password &&
    !u.search &&
    !hosts.some((h) => h.split(':')[1] === u.port)
  );
}
export const devices = [
  { name: '데스크톱', width: 1440, height: 900 },
  { name: '모바일', width: 390, height: 844 },
];
// 사용자 로컬 앱 하나만 읽습니다. 로그인 쿠키와 운영 데이터의 변경 권한은 전달하지 않습니다.
export async function isolatedContext(
  browser: Browser,
  url: URL,
  width: number,
  height: number,
  onBlocked?: () => void,
) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    serviceWorkers: 'block',
    acceptDownloads: false,
  });
  await ctx.routeWebSocket('**/*', (ws) => ws.close());
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    try {
      if (new URL(req.url()).origin !== url.origin || req.method() !== 'GET') {
        if (req.method() !== 'GET') onBlocked?.();
        return await route.abort();
      }
      const response = await route.fetch({ maxRedirects: 0, timeout: 6000 });
      if (response.status() >= 300 && response.status() < 400 && response.headers().location)
        return await route.abort();
      await route.fulfill({ response });
    } catch {
      await route.abort().catch(() => {});
    }
  });
  return ctx;
}
function locate(root: Page | Locator, target: string) {
  return target.startsWith('문구:')
    ? root.getByText(target.slice(3).trim(), { exact: true })
    : root.locator('css=' + target);
}
// 문구가 본문에도 있어도 클릭은 화면에 보이는 조작 요소에서만 찾습니다.
function stepTarget(area: Locator, s: VerificationStep) {
  if (s.action === 'click' && s.target.startsWith('문구:')) {
    const name = { name: s.target.slice(3).trim(), exact: true };
    return area
      .getByRole('button', name)
      .or(area.getByRole('link', name))
      .or(area.getByRole('tab', name))
      .or(area.getByRole('menuitem', name))
      .filter({ visible: true });
  }
  return locate(area, s.target);
}
async function stepResult(area: Locator, s: VerificationStep): Promise<VerificationRow> {
  const row: VerificationRow = {
    stage: s.action,
    expected: [
      s.label || s.target.replace(/^문구:/, ''),
      s.action === 'absent' ? '표시 0개' : s.action === 'visible' ? '표시 1개 이상' : '클릭',
    ]
      .filter(Boolean)
      .join(' · '),
    actual: '',
    status: '통과',
  };
  const target = stepTarget(area, s);
  if (s.action === 'click') {
    const matches = await target.count();
    if (matches > 1)
      return {
        ...row,
        status: '검증 불가',
        actual: '대상 ' + matches + '개 · 미리보기에서 대상을 선택하세요.',
      };
    await target.click({ timeout: 3500 });
    row.actual = '클릭 완료';
    return row;
  }
  // 비동기 렌더링을 기다리면서 실제 화면에 보이는 요소만 셉니다.
  const visible = target.filter({ visible: true });
  const end = Date.now() + 2500;
  do {
    const count = await visible.count();
    row.actual = '표시 ' + count + '개';
    const pass = s.action === 'absent' ? count === 0 : count >= 1;
    if (pass) return row;
    await new Promise((r) => setTimeout(r, 100));
  } while (Date.now() < end);
  row.status = '실패';
  return row;
}
type Image = { id: string; bytes: Buffer };
async function screen(
  browser: Browser,
  plan: Plan,
  address: string,
  side: VerificationView['side'],
  device: (typeof devices)[number],
  images: Image[],
) {
  const view: VerificationView = { side, device: device.name, status: '검증 불가', rows: [] };
  let ctx: BrowserContext | undefined,
    blocked = false,
    stage = '미리보기 연결',
    expected = address;
  try {
    ctx = await isolatedContext(browser, new URL(address), device.width, device.height, () => {
      blocked = true;
    });
    const page = await ctx.newPage();
    const res = await page.goto(address, { waitUntil: 'load', timeout: 10000 });
    if (!res?.ok()) throw Error('미리보기 HTTP ' + (res?.status() ?? '응답 없음'));
    stage = '대상 영역 확인';
    expected = plan.area;
    const area = locate(page, plan.area || 'body');
    let captureArea: Locator | undefined = plan.area ? area : undefined;
    await area
      .first()
      .waitFor({ state: 'attached', timeout: 3000 })
      .catch(() => {});
    const count = await area.count();
    if (count !== 1) {
      view.status = count === 0 ? '실패' : '검증 불가';
      view.rows.push({ stage, expected, actual: '일치 영역 ' + count + '개', status: view.status });
      return view;
    }
    if (!(await area.isVisible())) {
      view.status = '실패';
      view.rows.push({ stage, expected, actual: '영역이 숨겨져 있습니다.', status: view.status });
      return view;
    }
    await area.scrollIntoViewIfNeeded({ timeout: 3000 });
    view.status = '통과';
    for (const s of plan.steps) {
      stage = s.action;
      expected = s.label || s.target;
      let row: VerificationRow;
      try {
        row = await stepResult(area, s);
      } catch (e) {
        row = {
          stage,
          expected,
          status: '검증 불가',
          actual: e instanceof Error ? e.message.split('\n')[0]!.slice(0, 250) : '단계 실행 오류',
        };
      }
      if (blocked)
        row = {
          ...row,
          status: '검증 불가',
          actual: '이 단계는 별도 쓰기 권한이 필요한 요청을 보냈습니다.',
        };
      // 별도 영역이 없으면 실제 단계에서 찾은 요소 주변을 증거로 남깁니다.
      // 숨김 확인으로 대상이 사라지면 직전 단계의 영역을 유지합니다.
      if (!plan.area) {
        const target = stepTarget(area, s).filter({ visible: true });
        if ((await target.count()) === 1) {
          const region = target.locator(
            'xpath=ancestor-or-self::*[self::section or self::article or self::form or self::main or self::dialog or @role="region"][1]',
          );
          captureArea = (await region.count()) ? region : target;
        }
      }
      view.rows.push(row);
      if (row.status !== '통과') {
        view.status = row.status;
        break;
      }
    }
    // 판정 후 같은 영역을 캡처합니다. 진단 이미지가 없어도 실패한 단계는 보존합니다.
    if (captureArea && (await captureArea.count()) === 1 && (await captureArea.isVisible())) {
      const bytes = await captureArea.screenshot({ timeout: 4000, animations: 'disabled' });
      view.image = randomUUID();
      images.push({ id: view.image, bytes });
    }
  } catch (e) {
    const status = view.status === '실패' ? '실패' : '검증 불가';
    view.status = status;
    view.rows.push({
      stage,
      expected,
      actual: e instanceof Error ? e.message.split('\n')[0]!.slice(0, 250) : '환경 확인 필요',
      status,
    });
  } finally {
    await ctx?.close();
  }
  return view;
}
async function apiCheck(plan: Plan, address: string, side: VerificationView['side']) {
  const view: VerificationView = { side, device: 'API', status: '검증 불가', rows: [] };
  try {
    const res = await fetch(address, { redirect: 'error', signal: AbortSignal.timeout(6000) });
    view.status = res.status === plan.status ? '통과' : '실패';
    view.rows.push({
      stage: 'HTTP 상태',
      expected: String(plan.status),
      actual: String(res.status),
      status: view.status,
    });
    await res.body?.cancel();
  } catch {
    view.rows.push({
      stage: 'API 조회',
      expected: address,
      actual: 'API 연결을 확인하세요.',
      status: '검증 불가',
    });
  }
  return view;
}
export async function verify(plan: Plan) {
  const images: Image[] = [],
    run: VerificationRun = {
      id: randomUUID(),
      at: Date.now(),
      title: plan.title,
      base: plan.base,
      url: plan.url,
      ...(plan.baseline ? { baseline: plan.baseline } : {}),
      views: [],
    };
  let browser: Browser | undefined;
  try {
    if (plan.kind === 'screen')
      browser = await chromium.launch({ channel: 'chrome', timeout: 10000 }).catch(() => undefined);
    for (const side of ['AS-IS', 'TO-BE'] as const) {
      const address = side === 'AS-IS' ? plan.baseline : plan.url;
      if (!address) continue;
      if (plan.kind === 'api') {
        run.views.push(await apiCheck(plan, address, side));
        continue;
      }
      for (const device of devices)
        run.views.push(
          browser
            ? await screen(browser, plan, address, side, device, images)
            : {
                side,
                device: device.name,
                status: '검증 불가',
                rows: [
                  {
                    stage: '브라우저 시작',
                    expected: 'Chrome 실행',
                    actual: 'Chrome을 시작할 수 없습니다.',
                    status: '검증 불가',
                  },
                ],
              },
        );
    }
  } finally {
    await browser?.close();
  }
  return { run, images };
}

// 분리된 브라우저의 이미지만 전달합니다. 미리보기 사이트의 스크립트가 대시보드에 들어오지 않습니다.
export async function targetPreview(
  address: string,
  offset: number,
  clicks: string[],
): Promise<VerificationPreview> {
  const browser = await chromium.launch({ channel: 'chrome', timeout: 10000 });
  try {
    let blocked = false;
    const ctx = await isolatedContext(browser, new URL(address), 1440, 900, () => {
      blocked = true;
    });
    const page = await ctx.newPage();
    const response = await page.goto(address, { waitUntil: 'load', timeout: 10000 });
    if (!response?.ok()) throw Error('preview');
    const area = page.locator('body');
    for (const target of clicks) {
      const row = await stepResult(area, { action: 'click', target, value: '' });
      if (row.status !== '통과' || blocked) throw Error('click');
    }
    await page.evaluate((y) => window.scrollTo({ top: y, behavior: 'instant' }), offset);
    const snapshot = await page.evaluate(() => {
      const elements: VerificationPreview['elements'] = [];
      for (const el of document.body.querySelectorAll<HTMLElement>('*')) {
        const r = el.getBoundingClientRect();
        if (
          r.width < 2 ||
          r.height < 2 ||
          r.bottom <= 0 ||
          r.top >= innerHeight ||
          r.right <= 0 ||
          r.left >= innerWidth ||
          getComputedStyle(el).visibility === 'hidden'
        )
          continue;
        let node: Element | null = el;
        const parts: string[] = [];
        while (node && node !== document.body) {
          if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
            parts.unshift('#' + CSS.escape(node.id));
            break;
          }
          const tag = node.localName;
          let index = 1;
          for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling)
            if (prev.localName === tag) index++;
          parts.unshift(tag + ':nth-of-type(' + index + ')');
          node = node.parentElement;
        }
        if (node === document.body) parts.unshift('body');
        const selector = parts.join(' > ');
        if (selector.length > 300) continue;
        elements.push({
          selector,
          label:
            el.localName +
            ' · ' +
            (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 60),
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
        });
      }
      return {
        offset: scrollY,
        more: scrollY + innerHeight < document.documentElement.scrollHeight - 1,
        elements,
      };
    });
    return {
      ...snapshot,
      image: (await page.screenshot({ type: 'jpeg', quality: 75 })).toString('base64'),
    };
  } finally {
    await browser.close();
  }
}
