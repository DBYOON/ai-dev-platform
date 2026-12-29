import { relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import express from 'express';
import {
  chatRequest,
  turnSchema,
  type PendingApproval,
  type ChatEvent,
  type ChatTurn,
} from '@ai/contracts';
import { CodexError, runCodex, type Runner } from './codex.ts';
import { transaction } from './database.ts';
import { checkedDirectory } from './sessions.ts';
import { SessionError } from './worktree.ts';

const columns = `SELECT id,session_id AS sessionId,client_request_id AS clientRequestId,
 prompt,answer,status,created_at AS createdAt,error_code AS error,denied,denial_reason AS denialReason FROM agent_turns`;
const running = "status IN ('ACCEPTED','RUNNING','INTERRUPTING')";
function parse(row: Record<string, unknown>) {
  return turnSchema.parse({ ...row, denied: Boolean(row.denied) });
}

export function createChat(db: DatabaseSync, root?: string, runner: Runner = runCodex) {
  const subscribers = new Set<(event: ChatEvent) => void>();
  const approvalSubscribers = new Set<() => void>();
  function approvalsChanged() {
    for (const notify of approvalSubscribers) notify();
  }
  let stopping = false;
  const interrupts = new Map<string, { session: string; turn: string; send: () => void }>();
  type Review = {
    id: string;
    turn: string;
    session: string;
    path: string;
    file: string;
    text: string;
    kind: 'add' | 'update';
    valid: () => boolean;
    expiresAt: number;
    resolve: (value: boolean, reason?: string) => void;
  };
  const reviews = new Map<string, Review>();
  function settle(sessionId: string, approved: boolean, status: string, reason?: string) {
    const request = reviews.get(sessionId);
    if (!request) return false;
    const expired = Date.now() >= request.expiresAt;
    const ok = approved && !expired;
    if (expired) status = 'EXPIRED';
    const changed = db
      .prepare(
        "UPDATE approvals SET status=?,decision=?,resolved_at=? WHERE id=? AND status='PENDING'",
      )
      .run(status, ok ? 'accept' : 'decline', Date.now(), request.id).changes;
    reviews.delete(sessionId);
    approvalsChanged();
    request.resolve(
      ok && Boolean(changed),
      reason ??
        (expired
          ? '승인 시간이 만료됐습니다. 현재 파일로 새 Diff를 생성하세요.'
          : status === 'RESOLVED' && !approved && changed
            ? '사용자가 승인 화면에서 이 패치를 거절했습니다. 해당 변경을 중단하세요.'
            : '승인 요청이 종료됐습니다. 작업 상태를 확인한 뒤 현재 파일로 새 Diff를 생성하세요.'),
    );
    change(request.session, request.turn, () => {});
    return Boolean(changed) && !expired;
  }
  const partial = new Map<string, string>();
  const current = new Map<string, { controller: AbortController; done: Promise<void> }>();
  function broadcast(event: ChatEvent) {
    for (const listener of subscribers) listener(event);
  }
  function info(id: string) {
    const session = db
      .prepare(
        `SELECT s.status,s.last_event_sequence,s.external_thread_id,s.requirement_id,r.content
 FROM agent_sessions s LEFT JOIN requirements r ON s.requirement_id=r.id WHERE s.id=?`,
      )
      .get(id);
    if (!session) throw new SessionError('NOT_FOUND', 404);
    return session;
  }
  function live(turn: ChatTurn) {
    const review = reviews.get(turn.sessionId);
    turn = { ...turn, canInterrupt: interrupts.get(turn.sessionId)?.turn === turn.id };
    if (review?.turn === turn.id) {
      const { id, path, text, expiresAt, kind } = review;
      turn = { ...turn, approval: { id, path, text, expiresAt, kind } };
    }
    return partial.has(turn.id) ? { ...turn, answer: partial.get(turn.id)! } : turn;
  }
  function snapshot(sessionId: string): Extract<ChatEvent, { type: 'session.snapshot' }> {
    const sequence = Number(info(sessionId).last_event_sequence);
    const turns = db
      .prepare(columns + ' WHERE session_id=? ORDER BY rowid')
      .all(sessionId)
      .map(parse)
      .map(live);
    return { type: 'session.snapshot', sessionId, sequence, turns };
  }
  function history(sessionId: string, after: number, through: number) {
    info(sessionId);
    return db
      .prepare(
        'SELECT sequence,event_type AS type,payload FROM session_events WHERE session_id=? AND sequence>? AND sequence<=? ORDER BY sequence LIMIT 500',
      )
      .all(sessionId, after, through)
      .map((row) => ({
        sequence: Number(row.sequence),
        type: String(row.type),
        payload: JSON.parse(String(row.payload)) as unknown,
      }));
  }
  function find(sessionId: string, key: string) {
    const row = db
      .prepare(columns + ' WHERE session_id=? AND client_request_id=?')
      .get(sessionId, key);
    if (!row) throw new SessionError('NOT_FOUND', 404);
    return parse(row);
  }
  // 순번과 상태 이력을 같은 트랜잭션에 저장하고 커밋이 끝난 후에만 전송합니다.
  function change(sessionId: string, id: string, write: () => void) {
    const event = transaction(db, () => {
      write();
      const turn = parse(db.prepare(columns + ' WHERE id=?').get(id)!);
      const sequence = Number(
        db
          .prepare(
            'UPDATE agent_sessions SET last_event_sequence=last_event_sequence+1 WHERE id=? RETURNING last_event_sequence',
          )
          .get(sessionId)!.last_event_sequence,
      );
      db.prepare('INSERT INTO session_events VALUES(?,?,?,?,?,?)').run(
        randomUUID(),
        sessionId,
        sequence,
        'turn.changed',
        JSON.stringify({ turnId: id, status: turn.status, denied: turn.denied }),
        Date.now(),
      );
      return { type: 'turn.changed' as const, sessionId, sequence, turn: live(turn) };
    });
    broadcast(event);
    return event.turn;
  }
  function finish(
    sessionId: string,
    id: string,
    status: ChatTurn['status'],
    error: string | null,
    answer?: string,
  ) {
    if (reviews.get(sessionId)?.turn === id) settle(sessionId, false, 'EXPIRED');
    interrupts.delete(sessionId);
    partial.delete(id);
    change(sessionId, id, () => {
      db.prepare(
        'UPDATE agent_turns SET status=?,error_code=?,answer=coalesce(?,answer),ended_at=? WHERE id=?',
      ).run(status, error, answer ?? null, Date.now(), id);
    });
  }
  function recover() {
    db.exec(
      "UPDATE approvals SET status='EXPIRED',resolved_at=unixepoch()*1000 WHERE status='PENDING'; UPDATE approvals SET status='UNKNOWN' WHERE status='SENDING'",
    );
    for (const row of db.prepare('SELECT id,session_id FROM agent_turns WHERE ' + running).all()) {
      finish(String(row.session_id), String(row.id), 'UNKNOWN', 'UNKNOWN');
    }
  }
  async function execute(
    turn: ChatTurn,
    threadId: string | null,
    prompt: string,
    signal: AbortSignal,
  ) {
    const { sessionId, id } = turn;
    let approvalFailure = '';
    let sent = false,
      chunkIndex = 0,
      text = '',
      lastSave = 0;
    try {
      const cwd = await checkedDirectory(db, sessionId, root);
      if (signal.aborted) throw new Error();
      const result = await runner({
        lastCompletedTurn: String(
          db
            .prepare(
              "SELECT external_turn_id FROM agent_turns WHERE session_id=? AND status='COMPLETED' AND external_turn_id IS NOT NULL ORDER BY rowid DESC LIMIT 1",
            )
            .get(sessionId)?.external_turn_id ?? '',
        ),
        cwd,
        threadId,
        prompt,
        signal,
        usage(input, output, cached) {
          db.prepare('INSERT OR REPLACE INTO turn_usage VALUES(?,?,?,?)').run(
            id,
            input,
            output,
            cached,
          );
        },
        limits(primary, secondary, primaryReset, secondaryReset) {
          db.prepare('INSERT OR REPLACE INTO account_limits VALUES(1,?,?,?,?,?)').run(
            primary,
            secondary,
            Date.now(),
            primaryReset,
            secondaryReset,
          );
        },
        command(item, label, state) {
          db.prepare('INSERT OR IGNORE INTO command_history VALUES(?,?,?,?,?)').run(
            id,
            item,
            label,
            state,
            Date.now(),
          );
        },
        thread(value) {
          db.prepare('UPDATE agent_sessions SET external_thread_id=? WHERE id=?').run(
            value,
            sessionId,
          );
        },
        dispatch() {
          if (signal.aborted) throw new Error();
          sent = true;
        },
        started(value) {
          change(sessionId, id, () =>
            db
              .prepare("UPDATE agent_turns SET external_turn_id=?,status='RUNNING' WHERE id=?")
              .run(value, id),
          );
        },
        expire() {
          if (reviews.get(sessionId)?.turn === id) settle(sessionId, false, 'EXPIRED');
        },
        interrupt(send) {
          interrupts.set(sessionId, { session: sessionId, turn: id, send });
          change(sessionId, id, () => {});
        },
        approve(requestId, path, text, kind = 'add', valid = () => true) {
          if (
            db
              .prepare('SELECT 1 FROM approvals WHERE process_instance_id=? AND request_id=?')
              .get(id, requestId)
          )
            return Promise.resolve(false);
          if (signal.aborted || !interrupts.has(sessionId) || reviews.has(sessionId))
            return Promise.resolve(false);
          const approvalId = randomUUID(),
            expiresAt = Date.now() + 120000;
          return new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => settle(sessionId, false, 'EXPIRED'), 120000);
            const abort = () => settle(sessionId, false, 'EXPIRED');
            signal.addEventListener('abort', abort, { once: true });
            reviews.set(sessionId, {
              id: approvalId,
              turn: id,
              session: sessionId,
              path,
              file: isAbsolute(path) ? relative(cwd, path) : path,
              kind,
              valid,
              text,
              expiresAt,
              resolve(value, reason) {
                if (!value) approvalFailure = reason ?? '';
                clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                if (!value) {
                  const decision = db
                    .prepare('SELECT status,decision FROM approvals WHERE id=?')
                    .get(approvalId);
                  approvalFailure =
                    decision?.status === 'RESOLVED' && decision.decision === 'decline'
                      ? '사용자가 승인 화면에서 이 패치를 거절했습니다. 해당 변경을 중단하세요.'
                      : '승인 요청이 만료되었거나 작업이 중단됐습니다. 현재 파일로 새 Diff를 생성하세요.';
                }
                resolve(value);
              },
            });
            change(sessionId, id, () =>
              db
                .prepare(
                  'INSERT INTO approvals(id,turn_id,process_instance_id,request_id,target_summary,expires_at) VALUES(?,?,?,?,?,?)',
                )
                .run(approvalId, id, id, requestId, path, expiresAt),
            );
            approvalsChanged();
          });
        },
        denied(reason) {
          const detail = approvalFailure || reason || null;
          approvalFailure = '';
          change(sessionId, id, () =>
            db
              .prepare('UPDATE agent_turns SET denied=1,denial_reason=? WHERE id=?')
              .run(detail, id),
          );
          return detail ?? undefined;
        },
        delta(delta) {
          text += delta;
          partial.set(id, text);
          // UI에는 즉시 전달하고 긴 응답의 디스크 기록은 묶어서 처리합니다.
          if (Date.now() - lastSave >= 250) {
            db.prepare('UPDATE agent_turns SET answer=? WHERE id=?').run(text, id);
            lastSave = Date.now();
          }
          broadcast({
            type: 'agent.message.delta',
            sessionId,
            turnId: id,
            chunkIndex: ++chunkIndex,
            payload: { text: delta },
          });
        },
      });
      finish(
        sessionId,
        id,
        result.status,
        result.status === 'FAILED' ? 'CODEX_FAILED' : null,
        result.answer,
      );
    } catch (error) {
      const code =
        error instanceof SessionError || error instanceof CodexError
          ? error.message
          : 'CODEX_START';
      finish(sessionId, id, sent ? 'UNKNOWN' : 'FAILED', sent ? 'UNKNOWN' : code, text);
    }
  }
  function submit(sessionId: string, body: unknown) {
    const input = chatRequest.safeParse(body);
    if (!input.success) throw new SessionError('INVALID_REQUEST', 400);
    const { clientRequestId: key, prompt } = input.data;
    const session = info(sessionId);
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          prompt,
          session.requirement_id,
          'read-only',
          ...(input.data.documentId ? [input.data.documentId] : []),
        ]),
      )
      .digest('hex');
    const existing = db
      .prepare(
        'SELECT request_fingerprint FROM agent_turns WHERE session_id=? AND client_request_id=?',
      )
      .get(sessionId, key);
    if (existing) {
      if (existing.request_fingerprint !== fingerprint)
        throw new SessionError('REQUEST_ID_CONFLICT');
      return { created: false, turn: find(sessionId, key) };
    }
    if (stopping || session.status !== 'ACTIVE') throw new SessionError('INVALID_STATE');
    if (
      db.prepare("SELECT 1 FROM agent_turns WHERE session_id=? AND status='UNKNOWN'").get(sessionId)
    )
      throw new SessionError('UNKNOWN');

    const document =
      input.data.documentId &&
      db
        .prepare(
          'SELECT d.name,d.content FROM documents d JOIN tickets t ON t.project_id=d.project_id JOIN agent_sessions s ON s.ticket_id=t.id WHERE d.id=? AND s.id=?',
        )
        .get(input.data.documentId, sessionId);
    if (input.data.documentId && !document) throw new SessionError('NOT_FOUND', 404);
    const reference = document
      ? '[선택한 참고 문서 · ' + document.name + ']\n' + document.content + '\n\n'
      : '';
    const id = randomUUID();
    const turn = change(sessionId, id, () => {
      // 개수 확인과 선점을 같은 SQLite 쓰기 트랜잭션에서 수행합니다.
      const active = db.prepare('SELECT session_id FROM agent_turns WHERE ' + running).all();
      if (active.length >= 2 || active.some((row) => row.session_id === sessionId))
        throw new SessionError('SESSION_BUSY');
      db.prepare(
        'INSERT INTO agent_turns(id,session_id,client_request_id,request_fingerprint,prompt,created_at) VALUES(?,?,?,?,?,?)',
      ).run(id, sessionId, key, fingerprint, prompt, Date.now());
    });
    const controller = new AbortController();
    const context = session.content
      ? '[티켓 요구사항 · 참고 자료]\n' + session.content + '\n\n[사용자 요청]\n'
      : '';
    const lastTurn = db
      .prepare(
        'SELECT denial_reason FROM agent_turns WHERE session_id=? AND id<>? ORDER BY rowid DESC LIMIT 1',
      )
      .get(sessionId, id);
    const lastDecision = lastTurn?.denial_reason
      ? '[직전 작업의 대시보드 승인 기록] ' + lastTurn.denial_reason + '\n\n'
      : '';
    const done = execute(
      turn,
      session.external_thread_id ? String(session.external_thread_id) : null,
      lastDecision + reference + context + prompt,
      controller.signal,
    )
      .catch(() => console.error('작업 결과 저장 실패', id))
      .finally(() => {
        current.delete(id);
      });
    current.set(id, { controller, done });
    return { created: true, turn };
  }
  const router: express.Router = express.Router();
  router.get('/approvals/pending', (_req, res) => {
    const lookup = db.prepare(`SELECT p.id AS projectId,p.name AS projectName,t.id AS ticketId,
      t.title,COALESCE(j.issue_key,'#'||t.number) AS ticketLabel FROM agent_sessions s
      JOIN tickets t ON t.id=s.ticket_id JOIN projects p ON p.id=t.project_id
      LEFT JOIN jira_ticket_links j ON j.ticket_id=t.id WHERE s.id=? AND t.deleted_at IS NULL`);
    const pending: PendingApproval[] = [];
    for (const review of reviews.values()) {
      if (review.expiresAt <= Date.now()) continue;
      const row = lookup.get(review.session);
      if (row)
        pending.push({
          id: review.id,
          sessionId: review.session,
          file: review.file,
          expiresAt: review.expiresAt,
          projectId: String(row.projectId),
          projectName: String(row.projectName),
          ticketId: String(row.ticketId),
          ticketLabel: String(row.ticketLabel),
          title: String(row.title),
        });
    }
    res.json(pending);
  });
  router.post(
    '/sessions/:id/approvals/:approval',
    express.json({ limit: '1kb' }),
    async (req, res) => {
      const review = reviews.get(req.params.id);
      if (!review || review.session !== req.params.id || review.id !== req.params.approval)
        throw new SessionError('INVALID_STATE');
      if (!['accept', 'decline'].includes(req.body?.decision))
        throw new SessionError('INVALID_REQUEST', 400);
      if (req.body.decision === 'accept') {
        await checkedDirectory(db, req.params.id, root);
        if (reviews.get(req.params.id)?.id !== req.params.approval)
          throw new SessionError('INVALID_STATE');
        if (!review.valid()) {
          settle(
            req.params.id,
            false,
            'EXPIRED',
            '승인 대기 중 파일 상태가 바뀌었습니다. 현재 파일을 다시 읽고 새 Diff를 생성하세요.',
          );
          throw new SessionError('STALE_PATCH');
        }
      }
      if (!settle(req.params.id, req.body.decision === 'accept', 'RESOLVED'))
        throw new SessionError('INVALID_STATE');
      res.json({ ok: true });
    },
  );
  router.post('/sessions/:id/interrupt', express.json({ limit: '1kb' }), (req, res) => {
    const interrupt = interrupts.get(req.params.id);
    if (!interrupt || interrupt.session !== req.params.id || interrupt.turn !== req.body?.turnId)
      throw new SessionError('INVALID_STATE');
    const { session, turn, send } = interrupt;
    interrupts.delete(session);
    settle(session, false, 'EXPIRED');
    change(session, turn, () =>
      db.prepare("UPDATE agent_turns SET status='INTERRUPTING' WHERE id=?").run(turn),
    );
    send();
    res.status(202).json({ ok: true });
  });
  router.get('/sessions/:id/events', (req, res) => {
    const after = Number(req.query.after ?? 0),
      through = Number(req.query.through ?? info(req.params.id).last_event_sequence);
    if (
      !Number.isSafeInteger(after) ||
      !Number.isSafeInteger(through) ||
      after < 0 ||
      through < after
    )
      throw new SessionError('INVALID_REQUEST', 400);
    res.json(history(req.params.id, after, through));
  });
  router.get('/sessions/:id/turns', (req, res) => {
    res.json(snapshot(req.params.id));
  });
  router.get('/sessions/:id/turns/by-request/:key', (req, res) => {
    res.json(find(req.params.id, req.params.key));
  });
  router.post(
    '/sessions/:id/turns',
    express.json({ limit: '128kb', inflate: false }),
    (req, res) => {
      const { created, turn } = submit(req.params.id, req.body);
      res.status(created ? 202 : 200).json(turn);
    },
  );
  const errors: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof SessionError)
      res.status(error.status).json({ error: { code: error.message } });
    else next(error);
  };
  router.use(errors);
  return {
    router,
    snapshot,
    history,
    subscribers,
    approvalSubscribers,
    recover,
    async shutdown() {
      stopping = true;
      const jobs = [...current.values()];
      for (const job of jobs) job.controller.abort();
      await Promise.all(jobs.map((job) => job.done));
    },
  };
}
export type Chat = ReturnType<typeof createChat>;
