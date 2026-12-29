import { inspectPatch, reviewFile } from './review.ts';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { z } from 'zod';

export interface Job {
  usage?: (input: number, output: number, cached: number | null) => void;
  limits?: (
    primary: number,
    secondary: number | null,
    primaryReset: number | null,
    secondaryReset: number | null,
  ) => void;
  command?: (item: string, label: string, state: string) => void;
  cwd: string;
  threadId: string | null;
  lastCompletedTurn?: string;
  prompt: string;
  signal: AbortSignal;
  thread: (id: string) => void;
  dispatch: () => void;
  started: (id: string) => void;
  delta: (text: string) => void;
  denied: (reason?: string) => string | void;
  expire?: () => void;
  interrupt?: (send: () => void) => void;
  approve?: (
    requestId: string | number,
    path: string,
    text: string,
    kind?: 'add' | 'update',
    valid?: () => boolean,
  ) => Promise<boolean>;
}
export type Runner = (
  job: Job,
) => Promise<{ answer: string; status: 'COMPLETED' | 'FAILED' | 'INTERRUPTED' }>;
export class CodexError extends Error {}
const message = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const policy = z.object({
  cwd: z.string(),
  thread: z.object({ id: z.string().min(1) }),
  sandbox: z.object({ type: z.literal('readOnly'), networkAccess: z.literal(false) }),
  approvalPolicy: z.literal('on-request'),
  approvalsReviewer: z.literal('user'),
  modelProvider: z.literal('openai'),
});
const notice = z.object({
  threadId: z.string(),
  turnId: z.string().optional(),
  turn: z.object({ id: z.string(), status: z.string() }).optional(),
  item: z.object({ type: z.string(), text: z.string().optional() }).optional(),
  delta: z.string().optional(),
});

// 승인 UI가 준비되기 전에는 도구 요청에 추가 권한을 부여하지 않습니다.
export function decline(method: string) {
  switch (method) {
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' };
    case 'item/fileChange/requestApproval':
    case 'item/commandExecution/requestApproval':
      return { decision: 'decline' };
    default:
      return null;
  }
}
export const runCodex: Runner = async (job) => {
  const { HOME, PATH, USER, TMPDIR, LANG } = process.env;
  const child = spawn(
    'codex',
    [
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'sandbox_mode="read-only"',
      '-c',
      'approval_policy="on-request"',
      '-c',
      'web_search="disabled"',
      '-c',
      'features.hooks=false',
      '-c',
      'features.apps=false',
      '-c',
      'features.multi_agent=false',
      '-c',
      'mcp_servers={}',
    ],
    { cwd: job.cwd, env: { HOME, PATH, USER, TMPDIR, LANG }, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stream = lines[Symbol.asyncIterator]();
  const stop = () => {
    lines.close();
    child.kill('SIGTERM');
  };
  child.on('error', stop);
  child.stdin.on('error', stop);
  job.signal.addEventListener('abort', stop, { once: true });
  let serial = 0;
  let interruptId: number | undefined, interruptTimer: NodeJS.Timeout | undefined;
  child.once('close', () => job.expire?.());

  let threadKey = '',
    turnKey = '',
    announced = false;
  const items = new Map<string, unknown>();
  let baseline: { inputTokens: number; outputTokens: number; cached: number | null } | undefined;
  function track(packet: z.infer<typeof message>) {
    const p = notice.safeParse(packet.params);
    if (
      !turnKey ||
      !p.success ||
      p.data.threadId !== threadKey ||
      (p.data.turnId ?? p.data.turn?.id) !== turnKey
    )
      return;
    if (packet.method === 'thread/tokenUsage/updated') {
      const counts = z.object({
        inputTokens: z.number().int().nonnegative(),
        outputTokens: z.number().int().nonnegative(),
        cachedInputTokens: z.number().int().nonnegative().optional(),
      });
      const usage = z
        .object({ tokenUsage: z.object({ total: counts, last: counts }) })
        .safeParse(packet.params);
      if (usage.success) {
        // total은 대화 누계입니다. 이번 요청의 첫 이벤트 직전 값을 빼서 중복 집계를 피합니다.
        const { total, last } = usage.data.tokenUsage;
        baseline ??= {
          inputTokens: total.inputTokens - last.inputTokens,
          outputTokens: total.outputTokens - last.outputTokens,
          cached:
            total.cachedInputTokens !== undefined && last.cachedInputTokens !== undefined
              ? total.cachedInputTokens - last.cachedInputTokens
              : null,
        };
        job.usage?.(
          Math.max(0, total.inputTokens - baseline.inputTokens),
          Math.max(0, total.outputTokens - baseline.outputTokens),
          baseline.cached !== null && total.cachedInputTokens !== undefined
            ? Math.max(0, total.cachedInputTokens - baseline.cached)
            : null,
        );
      }
    }
    if (packet.method === 'turn/started' && !announced) {
      announced = true;
      job.interrupt?.(() => {
        interruptId = ++serial;
        send({
          id: interruptId,
          method: 'turn/interrupt',
          params: { threadId: threadKey, turnId: turnKey },
        });
        interruptTimer = setTimeout(stop, 15000);
      });
    }
    const raw = z
      .object({ item: z.object({ id: z.string() }).passthrough() })
      .safeParse(packet.params);
    if (
      raw.success &&
      raw.data.item.type === 'commandExecution' &&
      (packet.method === 'item/started' || packet.method === 'item/completed')
    ) {
      const command =
        String(raw.data.item.command ?? '')
          .split(/\s+/)[0]
          ?.split('/')
          .pop() || 'command';
      job.command?.(
        raw.data.item.id,
        command.slice(0, 80),
        packet.method === 'item/started' ? '시작' : String(raw.data.item.status ?? '완료'),
      );
    }
    if (raw.success && packet.method === 'item/started') items.set(raw.data.item.id, raw.data.item);
    if (raw.success && packet.method === 'item/completed') items.delete(raw.data.item.id);
  }
  const send = (packet: object) => child.stdin.write(JSON.stringify(packet) + '\n');
  const reported = new Set<string>();
  const buffered: Array<z.infer<typeof message>> = [];
  async function read() {
    while (!job.signal.aborted) {
      const next = await stream.next();
      if (next.done) break;
      const packet = message.parse(JSON.parse(next.value));
      if (interruptId !== undefined && packet.id === interruptId && !packet.method && packet.error)
        throw new CodexError('UNKNOWN');
      if (packet.method && packet.id !== undefined) {
        let result = decline(packet.method);
        let reason =
          packet.method === 'item/commandExecution/requestApproval'
            ? '명령 실행 권한 확대를 차단했습니다. 읽기 전용 명령으로 확인하고 파일 수정은 단일 파일 패치로 제출하세요.'
            : packet.method === 'item/permissions/requestApproval'
              ? '추가 권한 요청을 차단했습니다. 현재 워크트리에서 허용된 도구로 작업하세요.'
              : packet.method === 'item/fileChange/requestApproval'
                ? '패치 승인 요청의 세션·작업 식별자 또는 권한 범위를 검증할 수 없습니다. 현재 작업의 워크트리 안에서 다시 제출하세요.'
                : '대시보드가 지원하지 않는 도구 요청입니다. 현재 세션에 허용된 도구를 사용하세요.';
        const params = z
          .object({
            threadId: z.string(),
            turnId: z.string(),
            itemId: z.string(),
            grantRoot: z.null().optional(),
          })
          .safeParse(packet.params);
        if (
          packet.method === 'item/fileChange/requestApproval' &&
          params.success &&
          announced &&
          params.data.threadId === threadKey &&
          params.data.turnId === turnKey
        ) {
          const item = items.get(params.data.itemId);
          const inspection = inspectPatch(job.cwd, item);
          const file = inspection.file;
          reason =
            inspection.reason ?? '패치 승인이 완료되지 않았습니다. 승인 요청 상태를 확인하세요.';
          const valid = () => !!file && reviewFile(job.cwd, item)?.version === file.version;
          if (file && (await job.approve?.(packet.id, file.path, file.text, file.kind, valid))) {
            if (valid()) result = { decision: 'accept' };
            else reason = '승인 후 파일 상태가 변경됐습니다. 현재 내용으로 새 Diff를 생성하세요.';
          }
        }
        send(
          result
            ? { id: packet.id, result }
            : { id: packet.id, error: { code: -32601, message: 'Unsupported request' } },
        );
        if (!result || !('decision' in result) || result.decision !== 'accept') {
          const detail = job.denied(reason) || reason;
          // 승인 응답은 프로토콜 형식을 유지하고 사유는 같은 턴의 보충 입력으로 전달합니다.
          if (
            announced &&
            params.success &&
            params.data.threadId === threadKey &&
            params.data.turnId === turnKey &&
            !reported.has(detail)
          ) {
            reported.add(detail);
            send({
              id: ++serial,
              method: 'turn/steer',
              params: {
                threadId: threadKey,
                expectedTurnId: turnKey,
                input: [
                  { type: 'text', text: '[대시보드 승인 처리 결과] ' + detail, text_elements: [] },
                ],
              },
            });
          }
        }
        continue;
      }
      return packet;
    }
    throw new CodexError('CODEX_START');
  }
  async function rpc(method: string, params: object) {
    const id = ++serial;
    const timeout = setTimeout(stop, 30000);
    try {
      send({ id, method, params });
      for (;;) {
        const packet = await read();
        // turn/start 응답보다 먼저 도착한 이벤트도 ID 확인 후 처리합니다.
        if (packet.method) {
          if (method === 'turn/start') buffered.push(packet);
          continue;
        }
        if (packet.id !== id) continue;
        if (packet.error) {
          const locked =
            method === 'thread/resume' && z.object({ message: z.string() }).safeParse(packet.error);
          if (
            locked &&
            locked.success &&
            locked.data.message === `thread ${job.threadId} already has an active writer`
          )
            throw new CodexError('THREAD_BUSY');
          throw new CodexError('CODEX_FAILED');
        }
        return packet.result;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  const deadline = setTimeout(stop, 10 * 60_000);
  try {
    await rpc('initialize', {
      clientInfo: { name: 'ai_dashboard', title: 'AI Dev Platform', version: '0.6.0' },
    });
    send({ method: 'initialized', params: {} });
    const account = await rpc('account/read', { refreshToken: false });
    if (!z.object({ account: z.object({ type: z.literal('chatgpt') }) }).safeParse(account).success)
      throw new CodexError('CODEX_AUTH');
    const limits = z
      .object({
        rateLimits: z.object({
          primary: z.object({ usedPercent: z.number(), resetsAt: z.number().nullish() }),
          secondary: z
            .object({ usedPercent: z.number(), resetsAt: z.number().nullish() })
            .nullish(),
          spendControlReached: z.boolean().nullish(),
          rateLimitReachedType: z.unknown().optional(),
        }),
      })
      .safeParse(await rpc('account/rateLimits/read', {}));
    if (!limits.success) throw new CodexError('CODEX_LIMIT');
    const r = limits.data.rateLimits;
    job.limits?.(
      r.primary.usedPercent,
      r.secondary?.usedPercent ?? null,
      r.primary.resetsAt ?? null,
      r.secondary?.resetsAt ?? null,
    );
    if (
      r.primary.usedPercent >= 100 ||
      (r.secondary?.usedPercent ?? 0) >= 100 ||
      r.spendControlReached ||
      r.rateLimitReachedType
    )
      throw new CodexError('CODEX_LIMIT');
    // 이전 정책으로 만든 대화도 매 요청에서 최신 승인 절차를 전달받아야 합니다.
    const editInstructions =
      'Work only in the current worktree. For requested edits, use the native apply_patch tool with the absolute worktree path so the dashboard can display a Diff for approval. ' +
      'Submit exactly one file per patch, regardless of how many files the task needs. Explain approval failures using the dashboard reason and propose an actionable next step. Never infer a human rejection from a tool error alone. Use shell commands only for inspection. Do not write via shell or request escalated permissions. Stop if the user declines a patch.';
    const params = {
      developerInstructions: editInstructions,
      cwd: job.cwd,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
    };
    let forked = false;
    let response: unknown;
    try {
      response = job.threadId
        ? await rpc('thread/resume', { ...params, threadId: job.threadId })
        : await rpc('thread/start', { ...params, ephemeral: false });
    } catch (error) {
      if (
        !(error instanceof CodexError) ||
        error.message !== 'THREAD_BUSY' ||
        !job.lastCompletedTurn
      )
        throw error;
      // 데스크톱 대화의 잠금을 존중하고 웹에서 완료된 마지막 응답까지 이어받습니다.
      response = await rpc('thread/fork', {
        ...params,
        threadId: job.threadId,
        lastTurnId: job.lastCompletedTurn,
      });
      forked = true;
    }
    const thread = policy.safeParse(response);
    if (
      !thread.success ||
      thread.data.cwd !== job.cwd ||
      (job.threadId &&
        (forked ? thread.data.thread.id === job.threadId : thread.data.thread.id !== job.threadId))
    )
      throw new CodexError('CODEX_POLICY');
    const threadId = thread.data.thread.id;
    job.thread(threadId);
    job.dispatch();
    const result = z.object({ turn: z.object({ id: z.string().min(1) }) }).parse(
      await rpc('turn/start', {
        threadId,
        input: [
          { type: 'text', text: editInstructions, text_elements: [] },
          { type: 'text', text: job.prompt, text_elements: [] },
        ],
      }),
    );
    const turnId = result.turn.id;
    threadKey = threadId;
    turnKey = turnId;
    job.started(turnId);
    let partial = '';
    const answers: string[] = [];
    for (;;) {
      const event = buffered.shift() ?? (await read());
      track(event);
      const parsed = notice.safeParse(event.params);
      if (!parsed.success) continue;
      const p = parsed.data;
      if (p.threadId !== threadId || (p.turnId ?? p.turn?.id) !== turnId) continue;
      if (event.method === 'item/agentMessage/delta' && p.delta) {
        partial += p.delta;
        job.delta(p.delta);
      }
      if (event.method === 'item/completed' && p.item?.type === 'agentMessage' && p.item.text)
        answers.push(p.item.text);
      if (event.method === 'turn/completed' && p.turn) {
        const status =
          p.turn.status === 'completed'
            ? 'COMPLETED'
            : p.turn.status === 'interrupted'
              ? 'INTERRUPTED'
              : 'FAILED';
        return { answer: answers.join('\n\n') || partial, status };
      }
    }
  } finally {
    clearTimeout(deadline);
    clearTimeout(interruptTimer);
    job.signal.removeEventListener('abort', stop);
    lines.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      const terminate = setTimeout(() => child.kill('SIGTERM'), 1500);
      const force = setTimeout(() => child.kill('SIGKILL'), 4000);
      try {
        await closed;
      } finally {
        clearTimeout(terminate);
        clearTimeout(force);
      }
    }
  }
};
