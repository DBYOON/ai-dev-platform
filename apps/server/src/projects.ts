import express from 'express';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import {
  projectInput,
  projectPatch,
  projectSchema,
  ticketPatch,
  ticketSchema,
  requirementInput,
} from '@ai/contracts';
import { localJiraStatus, readLinkedIssues, getJiraDetail } from './jira.ts';
import { transaction } from './database.ts';

class Failure extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}
function fail(status: number, code: string): never {
  throw new Failure(status, code);
}

// 작업 트리 최상위 경로만 허용합니다. 사용자 입력을 셸 명령으로 실행하지 않습니다.
async function repository(path: string) {
  try {
    const root = await realpath(path);
    const { stdout } = await promisify(execFile)(
      '/usr/bin/git',
      ['-C', root, 'rev-parse', '--show-toplevel'],
      {
        timeout: 3000,
        env: { PATH: '/usr/bin:/bin', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      },
    );
    if ((await realpath(stdout.trimEnd())) === root) return root;
  } catch {
    /* 원본 Git 오류에 포함된 경로는 응답하지 않습니다. */
  }
  return fail(422, 'INVALID_REPOSITORY');
}
const projects = 'SELECT id,name,repository_path AS repositoryPath FROM projects';
const tickets = `SELECT t.id,t.number,t.project_id AS projectId,t.title,t.status,t.priority,t.jira_priority_name AS jiraPriorityName,t.start_at AS startAt,t.due_at AS dueAt,t.revision,j.issue_key AS jiraIssueKey,
 coalesce((SELECT content FROM requirements WHERE ticket_id=t.id ORDER BY version DESC LIMIT 1),'') AS content
 FROM tickets t LEFT JOIN jira_ticket_links j ON j.ticket_id=t.id WHERE t.deleted_at IS NULL`;

export function projectRoutes(db: DatabaseSync, deleting = new Set<string>()): express.Router {
  const router = express.Router();
  // Jira 응답 대기 중 동일 티켓의 수정·삭제를 직렬화합니다.
  const saving = new Set<string>();
  function writable(id: string) {
    if (saving.has(id)) fail(409, 'TICKET_SAVING');
  }

  router.use(express.json({ limit: '256kb', inflate: false }));
  function project(id: string) {
    const row = db.prepare(projects + ' WHERE id=?').get(id);
    if (!row) fail(404, 'NOT_FOUND');
    return projectSchema.parse(row);
  }
  function ticket(id: string) {
    const row = db.prepare(tickets + ' AND t.id=?').get(id);
    if (!row) fail(404, 'NOT_FOUND');
    return ticketSchema.parse(row);
  }
  function guardSessions(projectId: string, ticketId: string | null = null) {
    const found = db
      .prepare(
        `SELECT 1 FROM tickets t JOIN agent_sessions s ON s.ticket_id=t.id LEFT JOIN worktrees w ON w.session_id=s.id
      WHERE t.project_id=? AND (? IS NULL OR t.id=?) AND (s.status NOT IN ('CLOSED','ARCHIVED') OR (w.id IS NOT NULL AND w.removed_at IS NULL)) LIMIT 1`,
      )
      .get(projectId, ticketId, ticketId);
    if (found) fail(409, 'SESSION_EXISTS');
  }
  function checkPath(path: string, id: string) {
    if (db.prepare('SELECT 1 FROM projects WHERE repository_path=? AND id<>?').get(path, id))
      fail(409, 'DUPLICATE_PATH');
  }
  function append(id: string, content: string) {
    db.prepare(
      `INSERT INTO requirements(id,ticket_id,content,created_at,version)
 SELECT ?,?,?,?,coalesce(max(version),0)+1 FROM requirements WHERE ticket_id=?`,
    ).run(randomUUID(), id, content, Date.now(), id);
  }
  router.get('/projects', (_req, res) => {
    res.json(db.prepare(projects + ' ORDER BY created_at DESC').all());
  });
  router.get('/projects/:id', (req, res) => {
    res.json(project(req.params.id));
  });
  router.post('/projects', async (req, res) => {
    const parsed = projectInput.safeParse(req.body);
    if (!parsed.success) fail(400, 'INVALID_REQUEST');
    const path = await repository(parsed.data.repositoryPath);
    const id = randomUUID();
    transaction(db, () => {
      checkPath(path, id);
      db.prepare('INSERT INTO projects(id,name,repository_path,created_at) VALUES(?,?,?,?)').run(
        id,
        parsed.data.name,
        path,
        Date.now(),
      );
    });
    res.status(201).json(project(id));
  });
  router.patch('/projects/:id', async (req, res) => {
    const id = req.params.id;
    const input = projectPatch.safeParse(req.body);
    if (!input.success) fail(400, 'INVALID_REQUEST');
    const patch = input.data;
    const path = patch.repositoryPath ? await repository(patch.repositoryPath) : undefined;
    transaction(db, () => {
      const old = project(id);
      if (path && path !== old.repositoryPath) guardSessions(id);
      if (path) checkPath(path, id);
      db.prepare('UPDATE projects SET name=?,repository_path=? WHERE id=?').run(
        patch.name ?? old.name,
        path ?? old.repositoryPath,
        id,
      );
    });
    res.json(project(id));
  });
  router.post('/projects/:id/jira/sync', async (req, res) => {
    const projectId = req.params.id;
    project(projectId);
    const links = db
      .prepare(
        `SELECT t.id,t.revision,t.jira_priority_name,t.start_at,t.due_at,j.issue_id,j.issue_key,j.site_url FROM tickets t
      JOIN jira_ticket_links j ON j.ticket_id=t.id WHERE t.project_id=? AND t.deleted_at IS NULL`,
      )
      .all(projectId);
    // 조회 중 웹 저장이 완료되면 이전 Jira 응답을 버립니다. 새 티켓은 생성하지 않습니다.
    const update = db.prepare(
      'UPDATE tickets SET title=?,status=?,start_at=?,due_at=?,jira_priority_name=?,revision=revision+1 WHERE id=? AND revision=? AND (title<>? OR status<>? OR start_at IS NOT ? OR due_at IS NOT ? OR jira_priority_name IS NOT ?) AND deleted_at IS NULL',
    );
    const skipped: string[] = [];
    const unavailable: string[] = [];
    for (let start = 0; start < links.length; start += 100) {
      const batch = links.slice(start, start + 100);
      const result = await readLinkedIssues(
        process.env,
        batch.map((l) => String(l.issue_id)),
      );
      if (result.error) fail(502, result.error);
      const remote = new Map(result.data.issues.map((issue) => [issue.id, issue]));
      transaction(db, () => {
        project(projectId);
        for (const link of batch) {
          const issue = remote.get(String(link.issue_id));
          if (saving.has(String(link.id))) continue;
          if (
            !issue &&
            link.site_url === result.site &&
            String(link.issue_key).startsWith(result.space + '-')
          ) {
            unavailable.push(String(link.issue_key));
            continue;
          }
          const status = issue && localJiraStatus(issue.fields.status.name);
          if (
            !issue ||
            !status ||
            link.site_url !== result.site ||
            issue.fields.project.key !== result.space ||
            !issue.fields.summary.trim() ||
            issue.fields.summary.length > 200
          ) {
            skipped.push(String(link.issue_key));
            continue;
          }
          const title = issue.fields.summary;
          const start = issue.startAt === undefined ? link.start_at! : issue.startAt;
          const due = issue.dueAt === undefined ? link.due_at! : issue.dueAt;
          if (start && due && String(start) > String(due)) {
            skipped.push(String(link.issue_key));
            continue;
          }
          // 필드가 생략된 응답은 기존 값을 유지하고 명시적인 null은 해제로 처리합니다.
          const priority =
            issue.fields.priority === undefined
              ? link.jira_priority_name!
              : (issue.fields.priority?.name ?? null);
          update.run(
            title,
            status,
            start,
            due,
            priority,
            String(link.id),
            Number(link.revision),
            title,
            status,
            start,
            due,
            priority,
          );
        }
      });
    }
    res.json({
      tickets: db.prepare(tickets + ' AND t.project_id=? ORDER BY t.number DESC').all(projectId),
      skipped,
      unavailable,
    });
  });
  router.get('/projects/:id/tickets', (req, res) => {
    project(req.params.id);
    res.json(db.prepare(tickets + ' AND t.project_id=? ORDER BY t.number DESC').all(req.params.id));
  });
  // 신규 티켓은 Jira에서 생성한 뒤 기존 배정 API로 가져옵니다.
  router.post('/projects/:id/tickets', (_req, res) =>
    res
      .status(405)
      .set('Allow', 'GET')
      .json({ error: { code: 'JIRA_MANAGED' } }),
  );
  router.get('/tickets/:id', (req, res) => {
    res.json(ticket(req.params.id));
  });
  router.get('/tickets/:id/jira-detail', async (req, res) => {
    const item = ticket(req.params.id);
    const link = db
      .prepare('SELECT site_url,issue_id FROM jira_ticket_links WHERE ticket_id=?')
      .get(item.id);
    if (!link) fail(404, 'NOT_FOUND');
    const result = await getJiraDetail(process.env, String(link.issue_id));
    if (result.error) fail(502, result.error);
    if (
      result.site !== link.site_url ||
      result.data.id !== link.issue_id ||
      result.data.project !== result.space
    )
      fail(409, 'JIRA_PROJECT');
    res.json(result.data);
  });
  router.patch('/tickets/:id', async (req, res) => {
    const input = ticketPatch.safeParse(req.body);
    if (!input.success) fail(400, 'INVALID_REQUEST');
    const id = req.params.id;
    writable(id);
    const old = ticket(id);
    if (old.jiraIssueKey) fail(403, 'JIRA_MANAGED');
    const next = ticketSchema.parse({ ...old, ...input.data });
    if (next.startAt && next.dueAt && next.startAt > next.dueAt) fail(400, 'INVALID_DATES');
    if (next.revision !== old.revision) fail(409, 'STALE_TICKET');
    saving.add(id);
    try {
      transaction(db, () => {
        const result = db
          .prepare(
            'UPDATE tickets SET title=?,status=?,priority=?,start_at=?,due_at=?,revision=revision+1 WHERE id=? AND revision=? AND deleted_at IS NULL',
          )
          .run(next.title, next.status, next.priority, next.startAt, next.dueAt, id, old.revision);
        if (!result.changes) fail(409, 'STALE_TICKET');
        if (next.content !== old.content) append(id, next.content);
      });
      res.json(ticket(id));
    } finally {
      saving.delete(id);
    }
  });
  router.delete('/tickets/:id', async (req, res) => {
    writable(req.params.id);
    guardSessions(ticket(req.params.id).projectId, req.params.id);
    const id = req.params.id;
    const item = ticket(id);
    saving.add(id);
    deleting.add(id);
    try {
      if (item.jiraIssueKey) {
        if (req.query.scope !== 'local') fail(403, 'JIRA_MANAGED');
        if (req.query.confirmJira !== item.jiraIssueKey) fail(409, 'JIRA_DELETE_CONFIRM');
        const link = db
          .prepare('SELECT site_url,issue_id,issue_key FROM jira_ticket_links WHERE ticket_id=?')
          .get(id)!;

        // 사용자가 삭제 사실을 확인했어도 같은 사이트에서 다시 보이면 웹 티켓을 보존합니다.
        const current = await readLinkedIssues(process.env, [String(link.issue_id)]);
        if (current.error) fail(502, current.error);
        if (
          current.site !== link.site_url ||
          !item.jiraIssueKey.startsWith(current.space + '-') ||
          current.data.issues.length
        )
          fail(409, 'JIRA_RECHECK');
      }
      db.prepare('UPDATE tickets SET deleted_at=? WHERE id=?').run(Date.now(), id);
      res.sendStatus(204);
    } finally {
      deleting.delete(id);
      saving.delete(id);
    }
  });
  router.get('/tickets/:id/requirements', (req, res) => {
    const { id } = ticket(req.params.id);
    res.json(
      db
        .prepare(
          'SELECT version,content,created_at AS createdAt FROM requirements WHERE ticket_id=? ORDER BY version DESC',
        )
        .all(id),
    );
  });
  router.post('/tickets/:id/requirements', (req, res) => {
    writable(req.params.id);
    const input = requirementInput.safeParse(req.body);
    if (!input.success) fail(400, 'INVALID_REQUEST');
    const id = req.params.id;
    transaction(db, () => {
      if (ticket(id).jiraIssueKey) fail(403, 'JIRA_MANAGED');
      append(id, input.data.content);
      db.prepare('UPDATE tickets SET revision=revision+1 WHERE id=?').run(id);
    });
    res.status(201).json(ticket(id));
  });
  const errors: express.ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof Failure) res.status(error.status).json({ error: { code: error.message } });
    else next(error);
  };
  router.use(errors);
  return router;
}
