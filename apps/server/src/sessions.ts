import { getJiraDetail } from './jira.ts';
import { changes, fileDiff } from './diff.ts';
import express from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { lstat } from 'node:fs/promises';
import { agentSessionSchema, startSession, cleanupInput, type AgentSession } from '@ai/contracts';
import { recordSessionState, transaction } from './database.ts';
import {
  gitOutput,
  validate,
  branches,
  createTree,
  verifyTree,
  removeTree,
  SessionError,
} from './worktree.ts';

const defaultRoot = join(
  homedir(),
  'Library',
  'Application Support',
  'AI Dev Platform',
  'worktrees',
);
const select = `SELECT s.id,s.ticket_id AS ticketId,s.status,coalesce(s.base_branch,'') AS baseBranch,
 coalesce(s.created_at,0) AS createdAt,s.ended_at AS endedAt,s.error_code AS errorCode,r.version AS requirementVersion,
 w.id AS treeId,w.path,w.branch,w.base_commit AS baseCommit,w.removed_at AS removedAt
 FROM agent_sessions s LEFT JOIN requirements r ON r.id=s.requirement_id
 LEFT JOIN worktrees w ON w.session_id=s.id`;

function list(
  db: DatabaseSync,
  ticketId: string | null = null,
  id: string | null = null,
): AgentSession[] {
  const rows = db
    .prepare(
      select +
        ' WHERE (? IS NULL OR s.ticket_id=?) AND (? IS NULL OR s.id=?) ORDER BY s.created_at DESC',
    )
    .all(ticketId, ticketId, id, id);
  return rows.map(({ treeId, path, branch, baseCommit, removedAt, ...row }) =>
    agentSessionSchema.parse({
      ...row,
      agent: 'codex',
      worktree: treeId ? { id: treeId, path, branch, baseCommit, removedAt } : null,
    }),
  );
}
function context(db: DatabaseSync, ticketId: string) {
  const row = db
    .prepare(
      `SELECT t.project_id,p.repository_path,t.revision FROM tickets t
 JOIN projects p ON p.id=t.project_id WHERE t.id=? AND t.deleted_at IS NULL`,
    )
    .get(ticketId);
  if (!row) throw new SessionError('NOT_FOUND', 404);
  return {
    repo: String(row.repository_path),
    project: String(row.project_id),
    revision: Number(row.revision),
  };
}
function get(db: DatabaseSync, id: string) {
  const session = list(db, null, id)[0];
  if (!session) throw new SessionError('NOT_FOUND', 404);
  return session;
}
function errorCode(error: unknown) {
  return error instanceof SessionError ? error.message : 'WORKTREE_FAILED';
}

// 재시작 시 작업 폴더를 다시 만들지 않고 디스크와 DB가 일치하는지 확인합니다.
async function check(db: DatabaseSync, root: string, session: AgentSession) {
  const { id, worktree } = session;
  if (session.status !== 'RECOVERING') recordSessionState(db, id, 'RECOVERING');
  try {
    if (!worktree) throw new SessionError('WORKTREE_MISMATCH');
    const { repo, project } = context(db, session.ticketId);
    await verifyTree(repo, root, project, id, worktree);
    recordSessionState(db, id, 'ACTIVE');
  } catch (error) {
    recordSessionState(db, id, 'ERROR', errorCode(error));
  }
}
export async function recoverSessions(db: DatabaseSync, root = defaultRoot) {
  const pending = list(db).filter((s) =>
    ['ACTIVE', 'PREPARING', 'CREATED', 'RECOVERING'].includes(s.status),
  );
  for (const s of pending)
    if (s.status !== 'RECOVERING') recordSessionState(db, s.id, 'RECOVERING');
  for (const s of pending) await check(db, root, { ...s, status: 'RECOVERING' });
}

export async function checkedDirectory(db: DatabaseSync, id: string, root = defaultRoot) {
  const session = get(db, id);
  if (session.status !== 'ACTIVE' || !session.worktree || session.worktree.removedAt !== null)
    throw new SessionError('INVALID_STATE');
  const { repo, project } = context(db, session.ticketId);
  await verifyTree(repo, root, project, id, session.worktree);
  return session.worktree.path;
}
function ensureIdle(db: DatabaseSync, id: string) {
  if (
    db
      .prepare(
        "SELECT 1 FROM agent_turns WHERE session_id=? AND status IN ('ACCEPTED','RUNNING','INTERRUPTING')",
      )
      .get(id) ||
    db
      .prepare(
        "SELECT 1 FROM verification_runs WHERE session_id=? AND json_extract(report,'$.playwright.status')='실행 중'",
      )
      .get(id)
  )
    throw new SessionError('SESSION_BUSY');
}

export function sessionRoutes(db: DatabaseSync, root = defaultRoot): express.Router {
  const router = express.Router();
  const busy = new Set<string>();
  router.use(
    ['/sessions', '/tickets/:id/sessions', '/worktrees'],
    express.json({ limit: '8kb', inflate: false }),
  );
  router.get('/tickets/:id/branches', async (req, res) => {
    const { repo } = context(db, req.params.id);
    res.json(await branches(repo));
  });
  router.get('/sessions', (req, res) => {
    const ticketId = typeof req.query.ticketId === 'string' ? req.query.ticketId : null;
    if (ticketId) context(db, ticketId);
    res.json(list(db, ticketId));
  });
  router.get('/sessions/:id', (req, res) => {
    res.json(get(db, req.params.id));
  });

  router.post('/tickets/:id/sessions', async (req, res) => {
    const input = startSession.safeParse(req.body);
    if (!input.success) throw new SessionError('INVALID_REQUEST', 400);
    const ticketId = req.params.id;
    const { repo, project, revision } = context(db, ticketId);
    const { baseBranch, clientRequestId, requirementIds } = input.data;
    const key = clientRequestId ?? randomUUID();
    const signature = JSON.stringify(input.data);
    function replay() {
      const previous = db
        .prepare(
          'SELECT id,creation_input FROM agent_sessions WHERE ticket_id=? AND creation_key=?',
        )
        .get(ticketId, key);
      if (!previous) return false;
      if (previous.creation_input !== signature) throw new SessionError('REQUEST_ID_CONFLICT');
      res.json(get(db, String(previous.id)));
      return true;
    }
    if (replay()) return;
    // 기본 생성 경로에서는 Jira의 현재 설명을 읽고, 명시적 문서 선택은 그대로 존중합니다.
    const link =
      requirementIds === undefined &&
      db.prepare('SELECT site_url,issue_id FROM jira_ticket_links WHERE ticket_id=?').get(ticketId);
    let jiraContent: string | undefined;
    if (link) {
      const result = await getJiraDetail(process.env, String(link.issue_id));
      if (replay()) return;
      if (result.error) throw new SessionError(result.error, 502);
      if (
        result.site !== link.site_url ||
        result.data.id !== link.issue_id ||
        result.data.project !== result.space
      )
        throw new SessionError('JIRA_PROJECT');
      if (context(db, ticketId).revision !== revision) throw new SessionError('STALE_TICKET');
      jiraContent = result.data.content;
    }
    if (input.data.revision !== undefined && input.data.revision !== revision)
      throw new SessionError('STALE_TICKET');
    if (
      db
        .prepare(
          "SELECT 1 FROM agent_sessions WHERE ticket_id=? AND status IN ('CREATED','PREPARING','RECOVERING')",
        )
        .get(ticketId)
    )
      throw new SessionError('SESSION_BUSY');
    // Phase 4의 요구사항은 티켓당 한 문서이며 이전 버전도 보존합니다.
    const requirement = db
      .prepare(
        'SELECT id,content,version FROM requirements WHERE ticket_id=? ORDER BY version DESC LIMIT 1',
      )
      .get(ticketId);
    if (requirementIds?.length && requirementIds[0] !== requirement?.id)
      throw new SessionError('STALE_TICKET');
    const id = randomUUID();
    transaction(db, () => {
      let requirementId = requirementIds?.length === 0 ? null : (requirement?.id ?? null);
      if (jiraContent !== undefined) {
        if (!jiraContent.trim()) requirementId = null;
        else if (jiraContent !== requirement?.content) {
          requirementId = randomUUID();
          db.prepare(
            'INSERT INTO requirements(id,ticket_id,version,content,created_at) VALUES(?,?,?,?,?)',
          ).run(
            requirementId,
            ticketId,
            Number(requirement?.version ?? 0) + 1,
            jiraContent,
            Date.now(),
          );
        }
      }
      db.prepare(
        `INSERT INTO agent_sessions(id,ticket_id,base_branch,created_at,creation_key,creation_input,requirement_id)
 VALUES(?,?,?,?,?,?,?)`,
      ).run(id, ticketId, baseBranch, Date.now(), key, signature, requirementId);
      recordSessionState(db, id, 'PREPARING');
    });
    res.status(202).json(get(db, id));
    // Git 작업 중에는 SQLite 쓰기 트랜잭션을 유지하지 않습니다.
    async function prepare() {
      try {
        const tree = await createTree(
          repo,
          root,
          project,
          id,
          baseBranch,
          (path, branch, commit) => {
            db.prepare(
              'INSERT INTO worktrees(id,session_id,path,branch,base_commit,created_at) VALUES(?,?,?,?,?,?)',
            ).run(id, id, path, branch, commit, Date.now());
          },
        );
        await verifyTree(repo, root, project, id, { ...tree, id, removedAt: null });
        recordSessionState(db, id, 'ACTIVE');
      } catch (error) {
        const tree = get(db, id).worktree;
        if (tree) {
          // 생성되지 않은 경로만 정리 완료로 표시합니다. 부분 생성된 디렉터리는 보존합니다.
          const missing = await lstat(tree.path).then(
            () => false,
            (e: NodeJS.ErrnoException) => e.code === 'ENOENT',
          );
          if (missing)
            db.prepare('UPDATE worktrees SET removed_at=? WHERE id=?').run(Date.now(), id);
        }
        recordSessionState(db, id, 'ERROR', errorCode(error));
      }
    }
    void prepare().catch(() => console.error('세션 준비 기록 실패', id));
  });
  async function comparison(id: string) {
    const session = get(db, id);
    const tree = session.worktree;
    if (!tree) throw new SessionError('NO_WORKTREE');
    const project = db
      .prepare(
        'SELECT p.id,p.repository_path FROM projects p JOIN tickets t ON t.project_id=p.id WHERE t.id=?',
      )
      .get(session.ticketId)!;
    const repo = String(project.repository_path);
    if (tree.removedAt !== null) {
      const end = db
        .prepare('SELECT final_commit FROM worktrees WHERE id=?')
        .get(tree.id)?.final_commit;
      if (!end) throw new SessionError('NO_FINAL_COMMIT');
      await validate(repo);
      return { directory: repo, base: tree.baseCommit, branch: tree.branch, end: String(end) };
    }
    await verifyTree(repo, root, String(project.id), id, tree);
    return { directory: tree.path, base: tree.baseCommit, branch: tree.branch };
  }
  router.get('/sessions/:id/changes', async (req, res) => {
    const c = await comparison(req.params.id);
    res.json({
      base: c.base,
      branch: c.branch,
      source: c.end ? 'commit' : 'worktree',
      files: await changes(c),
    });
  });
  router.get('/sessions/:id/diff', async (req, res) => {
    if (typeof req.query.path !== 'string') throw new SessionError('INVALID_REQUEST', 400);
    res.json(
      await fileDiff(await comparison(req.params.id), req.query.path, req.query.untracked === '1'),
    );
  });
  router.get('/sessions/:id/history', (req, res) => {
    const session = get(db, req.params.id);
    const events = db
      .prepare(
        'SELECT event_type,payload,created_at FROM session_events WHERE session_id=? ORDER BY sequence',
      )
      .all(session.id);
    const seen = new Map<string, string>();
    const entries = events.flatMap((row) => {
      const event = JSON.parse(String(row.payload));
      const key = event.turnId ?? 'session';
      const state =
        String(event.status ?? row.event_type) + (event.denied ? ' · 권한 요청 거부' : '');
      if (seen.get(key) === state) return [];
      seen.set(key, state);
      return [
        {
          time: Number(row.created_at),
          label: event.turnId ? 'AI 작업' : '세션',
          detail: state + (event.turnId ? ' · ' + event.turnId.slice(0, 8) : ''),
        },
      ];
    });
    const decisions = db
      .prepare(
        'SELECT a.* FROM approvals a JOIN agent_turns t ON t.id=a.turn_id WHERE t.session_id=? AND a.resolved_at IS NOT NULL',
      )
      .all(session.id);
    for (const d of decisions)
      entries.push({
        time: Number(d.resolved_at),
        label: '승인 결정',
        detail:
          (d.status === 'EXPIRED' ? '만료' : d.decision === 'accept' ? '승인' : '거부') +
          ' · ' +
          d.target_summary,
      });
    for (const command of db
      .prepare(
        'SELECT c.* FROM command_history c JOIN agent_turns t ON t.id=c.turn_id WHERE t.session_id=?',
      )
      .all(session.id)) {
      entries.push({
        time: Number(command.at),
        label: '명령',
        detail: command.label + ' · ' + command.state,
      });
    }
    if (session.worktree?.removedAt)
      entries.push({ time: session.worktree.removedAt, label: '작업 공간', detail: '정리 완료' });
    res.json(entries.sort((a, b) => b.time - a.time));
  });
  router.post('/sessions/:id/check', async (req, res) => {
    const s = get(db, req.params.id);
    ensureIdle(db, s.id);
    if (!['ACTIVE', 'ERROR'].includes(s.status) || !s.worktree || s.worktree.removedAt !== null)
      throw new SessionError('INVALID_STATE');
    await check(db, root, s);
    res.json(get(db, s.id));
  });
  router.post('/sessions/:id/close', (req, res) => {
    const s = get(db, req.params.id);
    ensureIdle(db, s.id);
    if (!['ACTIVE', 'ERROR'].includes(s.status)) throw new SessionError('INVALID_STATE');
    recordSessionState(db, s.id, 'CLOSED');
    res.json(get(db, s.id));
  });
  router.post('/worktrees/:id/cleanup', async (req, res) => {
    const input = cleanupInput.safeParse(req.body);
    const row = db.prepare('SELECT session_id FROM worktrees WHERE id=?').get(req.params.id);
    if (!row) throw new SessionError('NOT_FOUND', 404);
    const s = get(db, String(row.session_id));
    const tree = s.worktree;
    if (!tree || tree.removedAt !== null || s.status !== 'CLOSED')
      throw new SessionError('INVALID_STATE');
    if (!input.success || input.data.branch !== tree.branch)
      throw new SessionError('INVALID_REQUEST', 400);
    if (busy.has(s.id)) throw new SessionError('SESSION_BUSY');
    const { repo, project } = context(db, s.ticketId);
    busy.add(s.id);
    try {
      await verifyTree(repo, root, project, s.id, tree);
      const finalCommit = (await gitOutput(tree.path, 'rev-parse', 'HEAD')).trim();
      await removeTree(repo, root, project, s.id, tree);
      db.prepare('UPDATE worktrees SET removed_at=?,final_commit=? WHERE id=?').run(
        Date.now(),
        finalCommit,
        tree.id,
      );
      res.json(get(db, s.id));
    } finally {
      busy.delete(s.id);
    }
  });
  const errors: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof SessionError)
      res.status(error.status).json({ error: { code: error.message } });
    else next(error);
  };
  router.use(errors);
  return router;
}
