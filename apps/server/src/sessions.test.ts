import { WebSocket } from 'ws';
import { attachSocket } from './socket.ts';
import { createChat } from './chat.ts';
import { decline, type Runner } from './codex.ts';
import { it, expect, afterEach, beforeEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  writeFileSync,
  rmSync,
  renameSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { openDatabase } from './database.ts';
import { createApp } from './app.ts';
import { createAuth } from './auth.ts';
import { recoverSessions } from './sessions.ts';
import type { AgentSession } from '@ai/contracts';

async function setup() {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'sessions-')));
  const repo = join(tmp, '테스트 repo');
  const root = join(tmp, 'worktrees');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync(
      '/usr/bin/git',
      [
        '-C',
        repo,
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'user.name=Test',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'file'), 'base');
  writeFileSync(join(repo, '.gitignore'), 'private.txt\n');
  git('add', 'file', '.gitignore');
  git('commit', '-qm', 'base');
  const db = openDatabase(join(tmp, 'state.sqlite'));
  db.prepare('INSERT INTO projects VALUES(?,?,?,?)').run('p', '로컬', repo, 0);
  db.exec(`INSERT INTO tickets(id,project_id,title,status,priority) VALUES('t','p','업무','TODO','NORMAL');
 INSERT INTO requirements VALUES('r','t',1,'텍스트',0)`);
  let now = 0;
  const auth = createAuth(() => now);
  let run: Runner = async () => {
    throw new Error('모의 실행기가 필요합니다.');
  };
  const chat = createChat(db, root, (job) => run(job));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error();
  const host = '127.0.0.1:' + addr.port;
  const origin = 'http://' + host;
  server.on('request', createApp(auth, host, host, db, root, chat));
  const stop = attachSocket(server, auth, chat, host, host);
  const socket = (source = origin, credential = cookie) =>
    new WebSocket('ws://' + host + '/api/v1/ws', {
      origin: source,
      headers: { Cookie: credential },
    });
  const login = await fetch(origin + '/api/v1/auth/exchange', {
    method: 'POST',
    headers: { origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: auth.issue() }),
  });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const { csrfToken } = await login.json();
  function send(path: string, data?: unknown, method = data ? 'POST' : 'GET') {
    return fetch(origin + '/api/v1' + path, {
      method,
      headers: { origin, cookie, 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  }
  async function create(baseBranch = 'main') {
    const response = await send('/tickets/t/sessions', { baseBranch });
    expect(response.status).toBe(202);
    const session = await response.json();
    for (let n = 0; n < 150; n++) {
      const current: AgentSession = await (await send('/sessions/' + session.id)).json();
      if (current.status !== 'PREPARING') return current;
      await delay(30);
    }
    throw new Error('준비 시간 초과');
  }
  return {
    root,
    repo,
    db,
    send,
    git,
    create,
    chat,
    socket,
    expire() {
      now += 31 * 60_000;
    },
    runner(value: Runner) {
      run = value;
    },
    async dispose() {
      stop();
      await chat.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}
let f: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  f = await setup();
});
afterEach(async () => {
  await f.dispose();
});
it('같은 티켓의 두 작업 공간과 원본의 파일이 독립적이며 복구 시 새 브랜치를 만들지 않는다', async () => {
  writeFileSync(join(f.repo, 'file'), 'original');
  const a = await f.create();
  const b = await f.create();
  expect(a.status, a.errorCode ?? '').toBe('ACTIVE');
  expect(b.status).toBe('ACTIVE');
  expect(a.requirementVersion).toBe(1);
  expect(a.worktree!.baseCommit).toBe(f.git('rev-parse', 'HEAD'));
  writeFileSync(join(a.worktree!.path, 'file'), 'new');
  expect(readFileSync(join(b.worktree!.path, 'file'), 'utf8')).toBe('base');
  expect(readFileSync(join(f.repo, 'file'), 'utf8')).toBe('original');
  await recoverSessions(f.db, f.root);
  const rows: AgentSession[] = await (await f.send('/sessions?ticketId=t')).json();
  expect(rows.map((s) => s.status)).toEqual(['ACTIVE', 'ACTIVE']);
  expect(f.git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(3);
});
it('종료와 별도 정리 확인, 무시 파일 보호 및 브랜치 보존', async () => {
  const s = await f.create();
  expect(s.status, s.errorCode ?? '').toBe('ACTIVE');
  const tree = s.worktree!;
  const cleanup = (confirm: boolean) =>
    f.send('/worktrees/' + tree.id + '/cleanup', { confirm, branch: tree.branch });
  expect((await cleanup(true)).status).toBe(409);
  expect((await f.send('/projects/p', undefined, 'DELETE')).status).toBe(404);
  expect((await f.send('/sessions/' + s.id + '/close', {})).status).toBe(200);
  expect(existsSync(tree.path)).toBe(true);
  expect((await f.send('/tickets/t', undefined, 'DELETE')).status).toBe(409);
  expect((await cleanup(false)).status).toBe(400);
  for (const name of ['private.txt', 'untracked.txt', 'file']) {
    const file = join(tree.path, name);
    writeFileSync(file, 'change');
    expect((await (await cleanup(true)).json()).error.code).toBe('WORKTREE_DIRTY');
    expect(readFileSync(file, 'utf8')).toBe('change');
    if (name === 'file') writeFileSync(file, 'base');
    else rmSync(file);
  }
  expect((await cleanup(true)).status).toBe(200);
  expect(existsSync(tree.path)).toBe(false);
  expect(f.git('rev-parse', tree.branch)).toBe(tree.baseCommit);
  expect((await f.send('/tickets/t', undefined, 'DELETE')).status).toBe(204);
});
it('잘못된 기준 브랜치는 실패 이력만 남기고 재시도는 새 세션으로 처리한다', async () => {
  const failed = await f.create('../main');
  expect(failed.errorCode).toBe('INVALID_BRANCH');
  expect(failed.worktree).toBeNull();
  expect((await f.create()).status).toBe('ACTIVE');
});
it('동일 생성 요청을 두 번 전송해도 세션은 하나만 생성한다', async () => {
  const input = { baseBranch: 'main', clientRequestId: randomUUID() };
  const post = () => f.send('/tickets/t/sessions', input);
  const [one, two] = await Promise.all([post(), post()]);
  const a = await one.json();
  expect((await two.json()).id).toBe(a.id);
  expect((await f.send('/tickets/t/sessions', { ...input, baseBranch: 'other' })).status).toBe(409);
  for (
    let i = 0;
    i < 150 && f.db.prepare('SELECT status FROM agent_sessions').get()!.status === 'PREPARING';
    i++
  )
    await delay(30);
  expect(f.db.prepare('SELECT status FROM agent_sessions').all()).toEqual([{ status: 'ACTIVE' }]);
});
it('작업 경로가 심볼릭 링크로 바뀌면 복구를 중단하고 원래 폴더를 돌려놓으면 재확인한다', async () => {
  const s = await f.create();
  const path = s.worktree!.path;
  renameSync(path, path + '.bak');
  symlinkSync(f.repo, path);
  await recoverSessions(f.db, f.root);
  expect((await (await f.send('/sessions/' + s.id)).json()).status).toBe('ERROR');
  rmSync(path);
  renameSync(path + '.bak', path);
  expect((await (await f.send('/sessions/' + s.id + '/check', {})).json()).status).toBe('ACTIVE');
});
it('작업 브랜치 충돌 시 기존 브랜치와 원본은 유지한다', async () => {
  const { createTree } = await import('./worktree.ts');
  f.git('branch', 'codex/collision');
  const before = f.git('rev-parse', 'codex/collision');
  await expect(createTree(f.repo, f.root, 'p', 'collision', 'main', () => {})).rejects.toThrow();
  expect(f.git('rev-parse', 'codex/collision')).toBe(before);
  expect(existsSync(join(f.root, 'p', 'collision'))).toBe(false);
});
it('생성 전에 변경된 티켓의 요청과 임의 경로 입력을 거부한다', async () => {
  expect((await f.send('/tickets/t/sessions', { baseBranch: 'main', revision: 2 })).status).toBe(
    409,
  );
  expect((await f.send('/tickets/t/sessions', { baseBranch: 'main', path: f.repo })).status).toBe(
    400,
  );
  expect(existsSync(f.root)).toBe(false);
});

it('동시 POST와 응답 유실 후 조회는 한 번만 실행하고 다른 내용의 키 재사용은 거부한다', async () => {
  const s = await f.create();
  const path = '/sessions/' + s.id + '/turns';
  const input = { clientRequestId: randomUUID(), prompt: '분석' };
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let prompt = '';
  f.runner(async (job) => {
    calls++;
    prompt = job.prompt;
    job.thread('thread-a');
    job.dispatch();
    job.started('turn-a');
    job.delta('부분');
    job.delta(' 응답');
    entered.resolve();
    await Promise.race([gate.promise, once(job.signal, 'abort')]);
    return { status: 'COMPLETED', answer: '최종 응답' };
  });
  const responses = await Promise.all([f.send(path, input), f.send(path, input)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 202]);
  await entered.promise;
  expect(prompt).toContain('텍스트');
  expect((await f.send(path, { ...input, prompt: '다른 내용' })).status).toBe(409);
  expect((await f.send(path, { ...input, clientRequestId: randomUUID() })).status).toBe(409);
  expect((await f.send('/sessions/' + s.id + '/close', {})).status).toBe(409);
  expect((await (await f.send(path)).json()).turns[0].answer).toBe('부분 응답');
  gate.resolve();
  await delay(20);
  expect((await (await f.send(path + '/by-request/' + input.clientRequestId)).json()).answer).toBe(
    '최종 응답',
  );
  expect((await f.send(path, input)).status).toBe(200);
  expect(calls).toBe(1);
});
it('두 번째 명시적 요청은 기존 대화를 사용하며 결과가 불확실한 요청은 재실행하지 않는다', async () => {
  const s = await f.create();
  const path = '/sessions/' + s.id + '/turns';
  const threads: (string | null)[] = [];
  f.runner(async (job) => {
    threads.push(job.threadId);
    job.thread('thread');
    job.dispatch();
    if (threads.length > 1) throw new Error('연결 유실');
    job.started('t');
    job.denied('파일별 Diff를 제출하세요.');
    return { status: 'COMPLETED', answer: '첫 답변' };
  });
  async function send() {
    const input = { clientRequestId: randomUUID(), prompt: '질문' };
    expect((await f.send(path, input)).status).toBe(202);
    for (let i = 0; i < 100; i++) {
      const turn = await (await f.send(path + '/by-request/' + input.clientRequestId)).json();
      if (!['ACCEPTED', 'RUNNING'].includes(turn.status)) return turn;
      await delay(25);
    }
    throw new Error('응답 시간 초과');
  }
  expect(await send()).toMatchObject({ denied: true, denialReason: '파일별 Diff를 제출하세요.' });
  expect((await send()).status).toBe('UNKNOWN');
  expect((await f.send(path, { clientRequestId: randomUUID(), prompt: '계속' })).status).toBe(409);
  expect(threads).toEqual([null, 'thread']);
});
it('서버 재시작 시 진행 중이던 작업을 불명 상태로 기록한다', async () => {
  const s = await f.create();
  f.db
    .prepare(
      "INSERT INTO agent_turns(id,session_id,client_request_id,request_fingerprint,status) VALUES('old',?,'key','fp','RUNNING')",
    )
    .run(s.id);
  f.chat.recover();
  expect(f.db.prepare('SELECT status FROM agent_turns').get()?.status).toBe('UNKNOWN');
});
it('유효한 쿠키와 정확한 출처가 없으면 WebSocket 연결을 거부한다', async () => {
  for (const open of [() => f.socket('https://example.org'), () => f.socket(undefined, '')]) {
    const ws = open();
    const [error] = await once(ws, 'error');
    expect(error.message).toContain('403');
  }
});
it('구독한 세션만 수신하며 연결이 끊겨도 진행 중인 부분 응답을 복구하고 로그아웃하면 연결을 닫는다', async () => {
  const a = await f.create();
  const b = await f.create();
  async function subscribe(id: string) {
    const ws = f.socket();
    await once(ws, 'open');
    const messages: Record<string, unknown>[] = [];
    ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
    ws.send(JSON.stringify({ type: 'session.subscribe', sessionId: id }));
    await once(ws, 'message');
    return { ws, messages };
  }
  const first = await subscribe(a.id);
  const other = await subscribe(b.id);
  const gate = Promise.withResolvers<void>();
  f.runner(async (job) => {
    job.dispatch();
    job.started('start');
    job.delta('부분');
    job.delta(' 답변');
    await Promise.race([gate.promise, once(job.signal, 'abort')]);
    return { status: 'COMPLETED', answer: '완료' };
  });
  await f.send('/sessions/' + a.id + '/turns', { prompt: '질문', clientRequestId: randomUUID() });
  for (let n = 0; n < 100 && first.messages.length < 5; n++) await delay(20);
  expect(first.messages.filter((m) => m.type === 'agent.message.delta')).toHaveLength(2);
  first.ws.close();
  const again = await subscribe(a.id);
  expect(again.messages[0]).toMatchObject({ turns: [{ answer: '부분 답변' }] });
  const final = once(again.ws, 'message');
  gate.resolve();
  await final;
  expect(again.messages.at(-1)).toMatchObject({ turn: { status: 'COMPLETED', answer: '완료' } });
  expect(other.messages).toHaveLength(1);
  const closed = once(again.ws, 'close');
  await f.send('/auth/logout', {});
  expect((await closed)[0]).toBe(4001);
});
it('만료된 로그인으로 다시 구독할 수 없다', async () => {
  const ws = f.socket();
  await once(ws, 'open');
  f.expire();
  ws.send(JSON.stringify({ type: 'session.subscribe', sessionId: randomUUID() }));
  expect((await once(ws, 'close'))[0]).toBe(4001);
});
it('쓰기 및 권한 확대 요청은 수락하지 않는다', () => {
  expect(decline('item/commandExecution/requestApproval')).toEqual({ decision: 'decline' });
  expect(decline('item/fileChange/requestApproval')).toEqual({ decision: 'decline' });
  expect(decline('item/permissions/requestApproval')).toEqual({ permissions: {}, scope: 'turn' });
  expect(decline('unknown')).toBeNull();
});

it('재구독한 두 탭의 결정 중 하나만 승인 원장에 반영한다', async () => {
  const s = await f.create();
  const requested = Promise.withResolvers<void>();
  let decisions = 0;
  f.runner(async (job) => {
    job.thread('thread');
    job.dispatch();
    job.started('turn');
    job.interrupt?.(() => {});
    const decision = job.approve!(1, join(job.cwd, 'notes.txt'), 'hello');
    requested.resolve();
    if (await decision) decisions++;
    return { status: 'COMPLETED', answer: 'done' };
  });
  const workspace = f.socket();
  await once(workspace, 'open');
  workspace.send(JSON.stringify({ type: 'approvals.subscribe' }));
  const changed = async (message: Promise<unknown[]>) =>
    expect(JSON.parse(String((await message)[0]))).toEqual({ type: 'approvals.changed' });
  await changed(once(workspace, 'message'));
  const created = once(workspace, 'message');
  const path = '/sessions/' + s.id;
  await f.send(path + '/turns', { clientRequestId: randomUUID(), prompt: '메모' });
  await requested.promise;
  const snap = await (await f.send(path + '/turns')).json();
  const card = snap.turns[0].approval;
  expect(card.text).toBe('hello');
  await changed(created);
  const list = async () => (await f.send('/approvals/pending')).json();
  expect(await list()).toEqual([
    expect.objectContaining({ id: card.id, sessionId: s.id, file: 'notes.txt' }),
  ]);
  const resolved = once(workspace, 'message');
  const decide = () => f.send(path + '/approvals/' + card.id, { decision: 'accept' });
  const results = await Promise.all([decide(), decide()]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  await changed(resolved);
  expect(await list()).toEqual([]);
  workspace.close();
  expect(decisions).toBe(1);
  const after = await (await f.send(path + '/turns')).json();
  expect(after.turns[0].approval).toBeUndefined();
});
it('삭제·기존 파일·작업 폴더 밖 대상은 승인 대상으로 만들지 않는다', async () => {
  const { reviewFile } = await import('./review.ts');
  const proposal = (path: string, type: string) => ({
    id: 'item',
    type: 'fileChange',
    changes: [{ path, kind: { type }, diff: 'hello' }],
  });
  expect(reviewFile(f.repo, proposal(join(f.repo, 'note.md'), 'add'))?.text).toBe('hello');
  for (const [path, type] of [
    [join(f.repo, 'note.md'), 'delete'],
    [join(f.repo, 'note.md'), 'update'],
    [join(f.repo, 'private', 'note.md'), 'add'],
    [join(f.root, 'note.md'), 'add'],
  ] as const) {
    expect(reviewFile(f.repo, proposal(path, type))).toBeUndefined();
  }
  writeFileSync(join(f.repo, 'note.md'), 'original');
  expect(reviewFile(f.repo, proposal(join(f.repo, 'note.md'), 'add'))).toBeUndefined();
});

it('승인 대기 중 중단하면 승인 카드를 만료시키고 종료 통지 후 중단을 확정한다', async () => {
  const s = await f.create();
  const requested = Promise.withResolvers<void>(),
    ended = Promise.withResolvers<void>();
  let interrupts = 0;
  f.runner(async (job) => {
    job.thread('thread');
    job.dispatch();
    job.started('turn');
    job.interrupt?.(() => {
      interrupts++;
    });
    const pending = job.approve!(7, join(job.cwd, 'note.txt'), 'note');
    requested.resolve();
    expect(await pending).toBe(false);
    await ended.promise;
    return { answer: '', status: 'INTERRUPTED' };
  });
  const base = '/sessions/' + s.id;
  await f.send(base + '/turns', { clientRequestId: randomUUID(), prompt: '메모' });
  await requested.promise;
  const before = await (await f.send(base + '/turns')).json();
  const turn = before.turns[0];
  expect((await f.send(base + '/interrupt', { turnId: turn.id })).status).toBe(202);
  expect((await f.send(base + '/interrupt', { turnId: turn.id })).status).toBe(409);
  expect(
    (await f.send(base + '/approvals/' + turn.approval.id, { decision: 'accept' })).status,
  ).toBe(409);
  const during = await (await f.send(base + '/turns')).json();
  expect(during.turns[0].status).toBe('INTERRUPTING');
  expect(during.turns[0].approval).toBeUndefined();
  const replay = await (
    await f.send(base + '/events?after=' + before.sequence + '&through=' + during.sequence)
  ).json();
  expect(replay.map((e: { sequence: number }) => e.sequence)).toEqual([
    before.sequence + 1,
    before.sequence + 2,
  ]);
  ended.resolve();
  await delay(10);
  expect((await (await f.send(base + '/turns')).json()).turns[0].status).toBe('INTERRUPTED');
  expect(interrupts).toBe(1);
});

it('기준 커밋 대비 추가·수정·삭제·미추적 라인과 경로 검증', async () => {
  const s = await f.create();
  const folder = s.worktree!.path;
  writeFileSync(join(folder, 'file'), 'new\n');
  rmSync(join(folder, '.gitignore'));
  writeFileSync(join(folder, 'added.txt'), 'hello\n');
  f.git('-C', folder, 'add', 'added.txt');
  writeFileSync(join(folder, '한 글.txt'), 'one\ntwo\n');
  const url = '/sessions/' + s.id;
  const list = await (await f.send(url + '/changes')).json();
  expect(list.base).toBe(s.worktree!.baseCommit);
  expect(list.files).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: 'file', status: '수정', added: 1, removed: 1 }),
      expect.objectContaining({ path: '.gitignore', status: '삭제' }),
      expect.objectContaining({ path: 'added.txt', status: '추가', added: 1 }),
      expect.objectContaining({ path: '한 글.txt', status: '미추적', added: 2 }),
    ]),
  );
  expect((await (await f.send(url + '/diff?path=file')).json()).patch).toContain('+new');
  expect((await f.send(url + '/diff?untracked=1&path=..%2Foutside')).status).toBe(404);
});
it('작업 공간을 정리한 후에도 정리 시점 커밋과 이력을 조회한다', async () => {
  const s = await f.create();
  const tree = s.worktree!;
  writeFileSync(join(tree.path, 'file'), 'committed\n');
  f.git('-C', tree.path, 'commit', '-qam', 'change');
  const url = '/sessions/' + s.id;
  await f.send(url + '/close', {});
  expect(
    (await f.send('/worktrees/' + tree.id + '/cleanup', { confirm: true, branch: tree.branch }))
      .status,
  ).toBe(200);
  const list = await (await f.send(url + '/changes')).json();
  expect(list.source).toBe('commit');
  expect(list.files[0].path).toBe('file');
  expect((await (await f.send(url + '/diff?path=file')).json()).patch).toContain('+committed');
  expect(
    (await (await f.send(url + '/history')).json()).map((v: { detail: string }) => v.detail),
  ).toContain('정리 완료');
});

it('포트폴리오 작업 폴더의 data.json만 수정 승인 대상으로 표시한다', async () => {
  const { reviewFile } = await import('./review.ts');
  for (const name of ['data.json', 'package.json']) {
    writeFileSync(join(f.repo, name), '{"name":"before"}\n');
  }
  f.git('add', 'data.json', 'package.json');
  f.git('commit', '-qm', 'project data');
  const tree = (await f.create()).worktree!;
  const diff = '@@ -1 +1 @@\n-{"name":"before"}\n+{"name":"after"}';
  function proposal(path: string) {
    return {
      id: 'item',
      type: 'fileChange',
      changes: [{ path, kind: { type: 'update', move_path: null }, diff }],
    };
  }
  expect(reviewFile(tree.path, proposal(join(tree.path, 'data.json')))).toMatchObject({
    kind: 'update',
    text: diff,
  });
  expect(reviewFile(tree.path, proposal(join(f.repo, 'data.json')))).toBeUndefined();
  expect(reviewFile(tree.path, proposal(join(tree.path, 'package.json')))).toBeUndefined();
});

it('승인 대기 중 추적된 소스의 원본이 바뀌면 수정 승인을 만료한다', async () => {
  const { reviewFile } = await import('./review.ts');
  writeFileSync(join(f.repo, 'title.ts'), 'before\n');
  f.git('add', 'title.ts');
  f.git('commit', '-qm', 'fixture');
  const s = await f.create();
  const file = join(s.worktree!.path, 'title.ts');
  const item = {
    id: 'item',
    type: 'fileChange',
    changes: [
      {
        path: file,
        kind: { type: 'update', move_path: null },
        diff: '@@ -1 +1 @@\n-before\n+after',
      },
    ],
  };
  const valid = reviewFile(s.worktree!.path, item);
  expect(valid?.kind).toBe('update');
  const ready = Promise.withResolvers<void>();
  f.runner(async (job) => {
    job.thread('thread');
    job.dispatch();
    job.started('turn');
    job.interrupt?.(() => {});
    const decision = job.approve!(
      1,
      file,
      valid!.text,
      'update',
      () => reviewFile(job.cwd, item)?.version === valid!.version,
    );
    ready.resolve();
    expect(await decision).toBe(false);
    return { status: 'COMPLETED', answer: 'expired' };
  });
  const path = '/sessions/' + s.id;
  await f.send(path + '/turns', { clientRequestId: randomUUID(), prompt: '변경' });
  await ready.promise;
  const before = await (await f.send(path + '/turns')).json();
  writeFileSync(file, 'manual edit');
  const response = await f.send(path + '/approvals/' + before.turns[0].approval.id, {
    decision: 'accept',
  });
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe('STALE_PATCH');
  expect(readFileSync(file, 'utf8')).toBe('manual edit');
});

it('두 세션의 승인과 중단을 분리하고 세 번째 요청을 막는다', async () => {
  const sessions = [await f.create(), await f.create(), await f.create()];
  f.runner(async (job) => {
    job.thread(randomUUID());
    job.dispatch();
    job.started(randomUUID());
    job.interrupt?.(() => {});
    const accepted = await job.approve!(1, join(job.cwd, 'note.md'), 'sample');
    return { status: 'COMPLETED', answer: accepted ? 'accepted' : 'declined' };
  });
  const routes = sessions.map((s) => '/sessions/' + s.id);
  const submit = (route: string) =>
    f.send(route + '/turns', { clientRequestId: randomUUID(), prompt: '샘플' });
  expect((await Promise.all(routes.slice(0, 2).map(submit))).map((r) => r.status)).toEqual([
    202, 202,
  ]);
  expect((await submit(routes[2]!)).status).toBe(409);
  const pending = async (route: string) => {
    for (let i = 0; i < 100; i++) {
      const turn = (await (await f.send(route + '/turns')).json()).turns[0];
      if (turn?.approval) return turn;
      await delay(25);
    }
    throw Error('승인 요청 시간 초과');
  };
  const [a, b] = await Promise.all(routes.slice(0, 2).map(pending));
  expect(
    (await f.send(routes[1] + '/approvals/' + a.approval.id, { decision: 'accept' })).status,
  ).toBe(409);
  expect((await f.send(routes[0] + '/interrupt', { turnId: a.id })).status).toBe(202);
  expect((await pending(routes[1]!)).approval.id).toBe(b.approval.id);
  expect(
    (await f.send(routes[1] + '/approvals/' + b.approval.id, { decision: 'accept' })).status,
  ).toBe(200);
});

it('프로젝트 문서는 선택한 요청에만 전달하고 재전송을 중복 실행하지 않는다', async () => {
  const s = await f.create(),
    request = '/sessions/' + s.id + '/turns';
  // 기존 프로젝트 문서를 채팅에 첨부하는 경로를 검증합니다.
  const documentId = randomUUID();
  f.db
    .prepare('INSERT INTO documents(id,project_id,name,content,created_at) VALUES(?,?,?,?,?)')
    .run(documentId, 'p', 'notes.md', '문서 샘플 314', Date.now());
  const prompts: string[] = [];
  const entered = Promise.withResolvers<void>();
  f.runner(async (job) => {
    prompts.push(job.prompt);
    entered.resolve();
    return { status: 'COMPLETED', answer: 'ok' };
  });
  const input = { clientRequestId: randomUUID(), prompt: '분석', documentId };
  expect((await f.send(request, input)).status).toBe(202);
  await entered.promise;
  expect((await f.send(request, input)).status).toBe(200);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('문서 샘플 314');
  expect((await f.send(request, { ...input, documentId: randomUUID() })).status).toBe(409);
  expect(
    (await f.send(request, { ...input, clientRequestId: randomUUID(), documentId: randomUUID() }))
      .status,
  ).toBe(404);
});

it('재시작 시 두 작업과 대기 중 승인을 각각 복구하고 재실행하지 않는다', async () => {
  const sessions = [await f.create(), await f.create()];
  for (const s of sessions) {
    f.db
      .prepare(
        "INSERT INTO agent_turns(id,session_id,client_request_id,request_fingerprint,status) VALUES(?,?,'k','f','RUNNING')",
      )
      .run(s.id, s.id);
    f.db
      .prepare(
        "INSERT INTO approvals(id,turn_id,process_instance_id,request_id,target_summary,expires_at) VALUES(?,?,?,1,'sample',?)",
      )
      .run(s.id, s.id, s.id, Date.now() + 60000);
  }
  f.chat.recover();
  for (const s of sessions) {
    const snap = await (await f.send('/sessions/' + s.id + '/turns')).json();
    expect(snap.turns[0].status).toBe('UNKNOWN');
    expect(snap.turns[0].approval).toBeUndefined();
    expect(f.db.prepare('SELECT status FROM approvals WHERE turn_id=?').get(s.id)?.status).toBe(
      'EXPIRED',
    );
  }
});

it('Jira 설명을 세션별로 고정하고 첫 채팅에 전달한다', async () => {
  const cloud = randomUUID();
  const site = 'https://api.atlassian.com/ex/jira/' + cloud;
  f.db
    .prepare('INSERT INTO jira_ticket_links(ticket_id,site_url,issue_id,issue_key) VALUES(?,?,?,?)')
    .run('t', site, '101', 'TEST-1');
  vi.stubEnv('JIRA_CLOUD_ID', cloud);
  vi.stubEnv('JIRA_EMAIL', 'test@example.invalid');
  vi.stubEnv('JIRA_API_TOKEN', 'test');
  vi.stubEnv('JIRA_PROJECT_KEY', 'TEST');
  const original = globalThis.fetch;
  let description = '최초 설명';
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
    String(url).startsWith(site + '/')
      ? Promise.resolve(
          Response.json({
            id: '101',
            key: 'TEST-1',
            fields: {
              summary: '요청',
              status: { name: '대기' },
              project: { key: 'TEST' },
              description,
            },
          }),
        )
      : original(url, init),
  );
  try {
    const first = await f.create();
    expect(first.requirementVersion).toBe(2);
    expect((await f.create()).requirementVersion).toBe(2);
    description = '수정된 설명';
    expect((await f.create()).requirementVersion).toBe(3);
    description = '';
    expect((await f.create()).requirementVersion).toBeNull();
    const captured = Promise.withResolvers<string>();
    f.runner(async (job) => {
      captured.resolve(job.prompt);
      return { status: 'COMPLETED', answer: '확인' };
    });
    expect(
      (
        await f.send('/sessions/' + first.id + '/turns', {
          clientRequestId: randomUUID(),
          prompt: '작업 시작',
        })
      ).status,
    ).toBe(202);
    expect(await captured.promise).toContain('최초 설명');
  } finally {
    mock.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('활성 Worktree에 테스트 실행기가 없으면 원인을 표시하고 미수집 테스트 실행을 거절한다', async () => {
  const session = await f.create();
  const path = '/sessions/' + session.id + '/playwright';
  const discovery = await f.send(path + '/discover', {});
  expect(discovery.status).toBe(200);
  expect(await discovery.json()).toMatchObject({
    tests: [],
    detail: expect.stringContaining(
      'Playwright 실행기를 찾지 못해 테스트 목록을 불러올 수 없습니다',
    ),
  });
  expect((await f.send(path + '/run', { ids: ['a'.repeat(64)] })).status).toBe(409);
  await f.send('/sessions/' + session.id + '/close', {});
  expect((await f.send(path + '/discover', {})).status).toBe(409);
});
