import { openDatabase } from './database.ts';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from './app.ts';
import { createAuth } from './auth.ts';
import { localHost, healthPath, authPaths, sessionSchema } from '@ai/contracts';

let time = 0;
const auth = createAuth(() => time);
const db = openDatabase(':memory:');
afterAll(() => db.close());
const server = createServer();
let base: string;
beforeAll(async () => {
  server.listen(0, localHost);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('포트 확인 실패');
  const host = localHost + ':' + address.port;
  base = 'http://' + host;
  server.on('request', createApp(auth, host, localHost + ':4000', db));
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
function exchange(code: string, origin = base) {
  return fetch(base + authPaths.exchange, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
}
async function login() {
  const res = await exchange(auth.issue());
  expect(res.status).toBe(200);
  const raw = res.headers.get('set-cookie')!;
  expect(raw).toMatch(/Path=\/; HttpOnly; SameSite=Strict/);
  expect(raw).not.toMatch(/Domain=/);
  const data = sessionSchema.parse(await res.json());
  return { cookie: raw.split(';')[0]!, ...data };
}
it('로그인 없이 보호된 API를 열 수 없다', async () => {
  for (const path of [healthPath, authPaths.session, '/api/v1/new']) {
    expect((await fetch(base + path)).status).toBe(401);
  }
});
it('인증 후 상태 응답과 세션 조회는 캐시하지 않는다', async () => {
  const { cookie, csrfToken } = await login();
  const headers = { cookie };
  const res = await fetch(base + healthPath, { headers });
  expect(res.headers.get('cache-control')).toBe('no-store');
  expect(await res.json()).toEqual({ status: 'ok', service: 'ai-dashboard', version: 'v1' });
  const session = await fetch(base + authPaths.session, { headers });
  expect(session.headers.get('cache-control')).toBe('no-store');
  expect((await session.json()).csrfToken).toBe(csrfToken);
  expect((await fetch(base + '/unknown', { headers })).status).toBe(404);
});
it('동시 요청도 코드를 한 번만 소비한다', async () => {
  const code = auth.issue();
  const results = await Promise.all([exchange(code), exchange(code)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
});
it('5회 실패 또는 5분 경과 시 올바른 코드도 거부한다', async () => {
  const code = auth.issue();
  for (let i = 0; i < 5; i++) expect((await exchange('wrong')).status).toBe(401);
  expect((await exchange(code)).status).toBe(401);
  const next = auth.issue();
  time += 300000;
  expect((await exchange(next)).status).toBe(401);
});
it('외부 Origin과 출처가 없는 POST, 잘못된 JSON을 거부한다', async () => {
  const code = auth.issue();
  expect((await exchange(code, 'https://example.org')).status).toBe(403);
  expect((await fetch(base + authPaths.exchange, { method: 'POST' })).status).toBe(403);
  const result = await fetch(base + authPaths.exchange, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: '{' + code,
  });
  expect(result.status).toBe(400);
  expect(await result.text()).not.toContain(code);
  expect((await exchange(code)).status).toBe(200);
});
it('위조 Host를 거부한다', async () => {
  const status = await new Promise((resolve, reject) => {
    request(base + healthPath, { headers: { Host: 'example.org' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on('error', reject)
      .end();
  });
  expect(status).toBe(403);
});
it('CSRF 토큰 검증과 로그아웃 후 쿠키 재사용 차단', async () => {
  const { cookie, csrfToken } = await login();
  const logout = (token: string) =>
    fetch(base + authPaths.logout, {
      method: 'POST',
      headers: { Origin: base, cookie, 'X-CSRF-Token': token },
    });
  expect((await logout('')).status).toBe(403);
  expect((await logout((await login()).csrfToken)).status).toBe(403);
  const response = await logout(csrfToken);
  expect(response.status).toBe(204);
  expect(response.headers.get('set-cookie')).toContain('1970');
  expect((await fetch(base + healthPath, { headers: { cookie } })).status).toBe(401);
});
it('자동 조회는 30분 비활동 만료를 연장하지 않는다', async () => {
  const { cookie, expiresAt } = await login();
  const get = () => fetch(base + authPaths.session, { headers: { cookie } });
  time += 29 * 60000;
  expect((await (await get()).json()).expiresAt).toBe(expiresAt);
  time += 60000;
  expect((await get()).status).toBe(401);
});
it('계속 활동해도 8시간이 지나거나 서버가 재시작되면 세션이 만료된다', () => {
  const id = auth.exchange(auth.issue())!;
  expect(createAuth().read(id)).toBeUndefined();
  for (let i = 1; i < 24; i++) {
    time += 20 * 60000;
    expect(auth.read(id, true)).toBeDefined();
  }
  time += 20 * 60000;
  expect(auth.read(id, true)).toBeUndefined();
});
it('재발급 시 이전 코드를 폐기한다', () => {
  const first = auth.issue();
  const second = auth.issue();
  expect(auth.exchange(first)).toBeUndefined();
  expect(auth.exchange(second)).toBeDefined();
});

import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

async function client() {
  const { cookie, csrfToken } = await login();
  return (path: string, method = 'GET', body?: unknown) =>
    fetch(base + '/api/v1' + path, {
      method,
      headers: {
        cookie,
        Origin: base,
        'X-CSRF-Token': csrfToken,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
}
it('프로젝트 API에 인증과 CSRF를 모두 적용한다', async () => {
  expect((await fetch(base + '/api/v1/projects')).status).toBe(401);
  const { cookie } = await login();
  expect(
    (await fetch(base + '/api/v1/projects', { method: 'POST', headers: { cookie, Origin: base } }))
      .status,
  ).toBe(403);
});
it('잘못된 경로와 하위 폴더를 거부하고 동시 등록 시 한 번만 생성한다', async () => {
  const send = await client();
  const root = mkdtempSync(join(tmpdir(), 'phase4 git '));
  try {
    const add = (repositoryPath: string) =>
      send('/projects', 'POST', { name: 'Git', repositoryPath });
    expect((await add(root)).status).toBe(422);
    execFileSync('/usr/bin/git', ['init', '-q', root]);
    mkdirSync(join(root, 'sub'));
    expect((await add(join(root, 'sub'))).status).toBe(422);
    const results = await Promise.all([add(root), add(root + '/.')]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it('프로젝트 수정, 티켓 수정 충돌과 요구사항 이력, 논리 삭제', async () => {
  const send = await client();
  const root = mkdtempSync(join(tmpdir(), 'phase4-git-'));
  try {
    execFileSync('/usr/bin/git', ['init', '-q', root]);
    const project = await (
      await send('/projects', 'POST', { name: '테스트', repositoryPath: root })
    ).json();
    const path = '/projects/' + project.id;
    expect((await (await send(path, 'PATCH', { name: '수정' })).json()).name).toBe('수정');
    expect((await send(path + '/tickets', 'POST', { title: '개발' })).status).toBe(405);
    // 전환 전에 등록된 로컬 티켓은 편집과 이력 조회를 계속 지원합니다.
    const ticket = { id: 'legacy-local' };
    db.prepare(
      "INSERT INTO tickets(id,project_id,title,status,priority) VALUES(?,?,?,'TODO','HIGH')",
    ).run(ticket.id, project.id, '개발');
    db.prepare(
      'INSERT INTO requirements(id,ticket_id,content,created_at,version) VALUES(?,?,?,0,1)',
    ).run('legacy-req', ticket.id, 'first');
    const url = '/tickets/' + ticket.id;
    const save = () => send(url, 'PATCH', { status: 'REVIEW', revision: 1, content: 'second' });
    const results = await Promise.all([save(), save()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const saved = await (await send(url)).json();
    expect(saved).toMatchObject({ priority: 'HIGH', status: 'REVIEW', revision: 2 });
    expect((await send(url + '/requirements', 'POST', { content: 'third' })).status).toBe(201);
    const history = await (await send(url + '/requirements')).json();
    expect(history.map((v: { content: string }) => v.content)).toEqual([
      'third',
      'second',
      'first',
    ]);
    expect((await send(path, 'DELETE')).status).toBe(404);
    expect((await send(path, 'PATCH', { restore: true })).status).toBe(400);
    expect((await send(url)).status).toBe(200);
    expect((await send(url, 'DELETE')).status).toBe(204);
    expect((await send(url)).status).toBe(404);
    expect(
      db.prepare('SELECT deleted_at FROM tickets WHERE id=?').get(ticket.id)?.deleted_at,
    ).toBeTypeOf('number');
    expect(existsSync(join(root, '.git'))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('Jira 제목이 바뀌면 연결된 티켓만 갱신하고 반복 조회로 티켓이나 리비전을 추가하지 않는다', async () => {
  const { cookie, csrfToken } = await login();
  const localFetch = fetch;
  const cloud = '00000000-0000-4000-8000-000000000001';
  vi.stubEnv('JIRA_CLOUD_ID', cloud);
  vi.stubEnv('JIRA_PROJECT_KEY', 'TEST');
  vi.stubEnv('JIRA_EMAIL', 'test@example.org');
  vi.stubEnv('JIRA_API_TOKEN', 'mock');
  vi.stubEnv('JIRA_START_DATE_FIELD', 'customfield_12345');
  const remote = vi.fn(async (url: URL, options: RequestInit) => {
    expect(url.pathname.endsWith('/issue/bulkfetch')).toBe(true);
    expect(JSON.parse(String(options.body)).issueIdsOrKeys).toEqual(['123']);
    return Response.json({
      issues: [
        {
          id: '123',
          key: 'TEST-1',
          fields: {
            priority: { name: '긴급 대응' },
            customfield_12345: '2026-01-03',
            duedate: '2026-01-05',
            summary: '수정된 제목',
            project: { key: 'TEST' },
            status: { name: '완료' },
          },
        },
      ],
    });
  });
  vi.stubGlobal('fetch', remote);
  try {
    db.exec(
      "INSERT INTO projects VALUES('sync','동기화','/sync',0); INSERT INTO tickets(id,project_id,title,status,priority) VALUES('linked','sync','기존 제목','TODO','NORMAL'),('local','sync','기존 제목','TODO','NORMAL')",
    );
    db.prepare('INSERT INTO jira_ticket_links VALUES(?,?,?,?)').run(
      'linked',
      'https://api.atlassian.com/ex/jira/' + cloud,
      '123',
      'TEST-1',
    );
    for (let i = 0; i < 2; i++) {
      const response = await localFetch(base + '/api/v1/projects/sync/jira/sync', {
        method: 'POST',
        headers: { Origin: base, Cookie: cookie, 'X-CSRF-Token': csrfToken },
      });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.skipped).toEqual([]);
      expect(result.tickets).toHaveLength(2);
      expect(result.tickets).toContainEqual(
        expect.objectContaining({
          id: 'linked',
          jiraPriorityName: '긴급 대응',
          title: '수정된 제목',
          startAt: '2026-01-03',
          dueAt: '2026-01-05',
          status: 'DONE',
          revision: 2,
        }),
      );
      expect(result.tickets).toContainEqual(
        expect.objectContaining({ id: 'local', title: '기존 제목', status: 'TODO', revision: 1 }),
      );
    }
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('연결된 티켓은 읽기 전용이고 웹에서 Jira 생성·삭제를 요청할 수 없다', async () => {
  const send = await client();
  db.exec(
    "INSERT INTO projects VALUES('managed','Jira','/managed',0); INSERT INTO tickets(id,project_id,title,status,priority) VALUES('managed-1','managed','업무','TODO','NORMAL')",
  );
  db.prepare('INSERT INTO jira_ticket_links VALUES(?,?,?,?)').run(
    'managed-1',
    'site',
    '7',
    'TEST-7',
  );
  expect(
    (
      await send('/projects/managed/tickets', 'POST', {
        title: '생성',
        jira: { typeId: '12', requestId: crypto.randomUUID() },
      })
    ).status,
  ).toBe(405);
  const path = '/tickets/managed-1';
  for (const fields of [
    { title: '편집' },
    { dueAt: null },
    { startAt: '2026-01-01' },
    { priority: 'HIGH' },
    { content: '내용' },
  ])
    expect((await send(path, 'PATCH', { ...fields, status: 'DONE', revision: 1 })).status).toBe(
      403,
    );
  expect((await send(path + '/requirements', 'POST', { content: '내용' })).status).toBe(403);
  expect((await send(path + '?confirmJira=TEST-7', 'DELETE')).status).toBe(403);
  expect((await send(path, 'PATCH', { revision: 1, status: 'TODO' })).status).toBe(403);
});
it('조회 불가 티켓은 유지하고 삭제 확인 후 재조회에서도 없을 때만 웹에서 제거한다', async () => {
  const { cookie, csrfToken } = await login();
  const local = fetch,
    headers = { origin: base, cookie, 'X-CSRF-Token': csrfToken };
  const cloud = '00000000-0000-4000-8000-000000000001';
  vi.stubEnv('JIRA_CLOUD_ID', cloud);
  vi.stubEnv('JIRA_PROJECT_KEY', 'TEST');
  vi.stubEnv('JIRA_EMAIL', 'dev@example.org');
  vi.stubEnv('JIRA_API_TOKEN', 'mock');
  let visible = false;
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    expect(url.pathname.endsWith('/issue/bulkfetch')).toBe(true);
    expect(init.method).toBe('POST');
    return Response.json({
      issues: visible
        ? [
            {
              id: '73',
              key: 'TEST-73',
              fields: { summary: '조회', status: { name: '해야 할 일' }, project: { key: 'TEST' } },
            },
          ]
        : [],
    });
  });
  try {
    db.exec(
      "INSERT INTO projects VALUES('missing','삭제 확인','/missing',0); INSERT INTO tickets(id,project_id,title,status,priority) VALUES('missing-73','missing','조회','TODO','NORMAL')",
    );
    db.prepare('INSERT INTO jira_ticket_links VALUES(?,?,?,?)').run(
      'missing-73',
      'https://api.atlassian.com/ex/jira/' + cloud,
      '73',
      'TEST-73',
    );
    const sync = await local(base + '/api/v1/projects/missing/jira/sync', {
      method: 'POST',
      headers,
    });
    const data = await sync.json();
    expect(data.unavailable).toEqual(['TEST-73']);
    expect(data.tickets).toHaveLength(1);
    const remove = () =>
      local(base + '/api/v1/tickets/missing-73?scope=local&confirmJira=TEST-73', {
        method: 'DELETE',
        headers,
      });
    visible = true;
    expect((await remove()).status).toBe(409);
    visible = false;
    expect((await remove()).status).toBe(204);
    expect((await local(base + '/api/v1/tickets/missing-73', { headers })).status).toBe(404);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
