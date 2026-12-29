import {
  allowedPreview,
  isolatedContext,
  devices,
  targetPreview,
  planSchema,
  verify,
} from './verification.ts';
import express from 'express';
import { localJiraStatus, checkJira, getJiraIssue, listJiraIssues } from './jira.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright-core';
import { z } from 'zod';
import { transaction } from './database.ts';

const scheduleInput = z.strictObject({
  title: z.string().trim().min(1).max(150),
  day: z.iso.date(),
  kind: z.enum(['개발', '배포', '시작']),
});

// 인증 미들웨어 뒤에서만 노출되는 프로젝트 자료와 세션 산출물입니다.
export function featureRoutes(db: DatabaseSync, webHost: string, apiHost: string): express.Router {
  const router = express.Router();
  let capturing = false;
  const body = express.json({ limit: '256kb', inflate: false });
  router.post('/jira/check', async (_req, res) => {
    const result = await checkJira(process.env);
    if (result.error)
      return res
        .status(result.error === 'JIRA_CONFIG' ? 409 : 502)
        .json({ error: { code: result.error } });
    res.json(result.project);
  });
  router.param('project', (req, res, next, id: string) => {
    if (!db.prepare('SELECT id FROM projects WHERE id=?').get(id))
      return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    next();
  });
  router.param('session', (req, res, next, id: string) => {
    if (!db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(id))
      return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    next();
  });
  router.get('/jira/issues', async (req, res) => {
    const page = z
      .string()
      .max(8192)
      .safeParse(req.query.page ?? '');
    if (!page.success) return res.status(400).json({ error: { code: 'INVALID_REQUEST' } });
    const result = await listJiraIssues(process.env, page.data);
    if (result.error) return res.status(502).json({ error: { code: result.error } });
    const owner = db.prepare(
      'SELECT p.name FROM jira_ticket_links l JOIN tickets t ON t.id=l.ticket_id JOIN projects p ON p.id=t.project_id WHERE l.site_url=? AND l.issue_id=?',
    );
    res.json({
      space: result.space,
      next: result.data.nextPageToken ?? '',
      issues: result.data.issues
        .filter((i) => i.fields.project.key === result.space)
        .map((i) => ({
          id: i.id,
          key: i.key,
          title: i.fields.summary,
          status: i.fields.status.name,
          owner: owner.get(result.site, i.id)?.name ?? null,
        })),
    });
  });
  router.post('/projects/:project/jira/issues/:issue', async (req, res) => {
    if (!/^\d+$/.test(req.params.issue))
      return res.status(400).json({ error: { code: 'INVALID_REQUEST' } });
    const result = await getJiraIssue(process.env, req.params.issue);
    if (result.error) return res.status(502).json({ error: { code: result.error } });
    const issue = result.data;
    if (issue.id !== req.params.issue || issue.fields.project.key !== result.space)
      return res.status(404).json({ error: { code: 'JIRA_PROJECT' } });
    const status = localJiraStatus(issue.fields.status.name);
    if (
      (issue.startAt && issue.dueAt && issue.startAt > issue.dueAt) ||
      !status ||
      !issue.fields.summary.trim() ||
      issue.fields.summary.length > 200
    )
      return res.status(422).json({ error: { code: 'JIRA_FIELDS' } });
    // 네트워크 조회 후 프로젝트와 소유권을 다시 확인해 동시 가져오기가 중복 티켓을 만들지 않게 합니다.
    const outcome = transaction(db, () => {
      if (!db.prepare('SELECT id FROM projects WHERE id=?').get(req.params.project))
        return 'NOT_FOUND';
      const linked = db
        .prepare(
          'SELECT t.project_id,t.deleted_at FROM jira_ticket_links l JOIN tickets t ON t.id=l.ticket_id WHERE l.site_url=? AND l.issue_id=?',
        )
        .get(result.site, issue.id);
      if (linked)
        return linked.project_id === req.params.project && linked.deleted_at === null
          ? 'existing'
          : 'JIRA_ASSIGNED';
      const id = randomUUID();
      db.prepare(
        "INSERT INTO tickets(id,project_id,title,status,priority,jira_priority_name,start_at,due_at) VALUES(?,?,?,?,'NORMAL',?,?,?)",
      ).run(
        id,
        req.params.project,
        issue.fields.summary,
        status,
        issue.fields.priority?.name ?? null,
        issue.startAt ?? null,
        issue.dueAt ?? null,
      );
      db.prepare(
        'INSERT INTO jira_ticket_links(ticket_id,site_url,issue_id,issue_key) VALUES(?,?,?,?)',
      ).run(id, result.site, issue.id, issue.key);
      return 'created';
    });
    if (outcome === 'NOT_FOUND') return res.status(404).json({ error: { code: outcome } });
    if (outcome === 'JIRA_ASSIGNED') return res.status(409).json({ error: { code: outcome } });
    res.status(outcome === 'created' ? 201 : 200).json({ key: issue.key });
  });
  router.get('/projects/:project/documents', (req, res) =>
    res.json(
      db
        .prepare(
          'SELECT id,name,created_at AS at FROM documents WHERE project_id=? ORDER BY created_at DESC',
        )
        .all(req.params.project),
    ),
  );
  router.post('/projects/:project/milestones', body, (req, res) => {
    const data = scheduleInput.safeParse(req.body);
    if (!data.success) return res.status(400).json({ error: { code: 'INVALID_REQUEST' } });
    const id = randomUUID();
    db.prepare('INSERT INTO milestones VALUES(?,?,?,?,?)').run(
      id,
      req.params.project,
      data.data.title,
      data.data.day,
      data.data.kind,
    );
    res.status(201).json({ id });
  });
  router.get('/projects/:project/overview', (req, res) => {
    const project = req.params.project;
    const joins =
      ' FROM agent_turns a JOIN agent_sessions s ON s.id=a.session_id JOIN tickets t ON t.id=s.ticket_id ';
    const usage = db
      .prepare(
        'SELECT s.id,t.title,sum(u.input) AS input,sum(u.output) AS output,sum(u.cached) AS cached ' +
          joins +
          ' JOIN turn_usage u ON u.turn_id=a.id WHERE t.project_id=? GROUP BY s.id ORDER BY max(a.created_at) DESC',
      )
      .all(project);
    const agenda = db
      .prepare(
        "SELECT id,title,day,kind FROM milestones WHERE project_id=? UNION ALL SELECT id,title,due_at AS day,'마감' AS kind FROM tickets WHERE project_id=? AND due_at IS NOT NULL AND deleted_at IS NULL UNION ALL SELECT id,title,start_at,'시작' FROM tickets WHERE project_id=? AND start_at IS NOT NULL AND deleted_at IS NULL ORDER BY day",
      )
      .all(project, project, project);
    res.json({
      usage,
      agenda,
      limits:
        db
          .prepare(
            'SELECT primary_pct AS primaryPct,secondary_pct AS secondaryPct,primary_reset AS primaryReset,secondary_reset AS secondaryReset,updated_at AS at FROM account_limits',
          )
          .get() ?? null,
    });
  });
  router.get('/sessions/:session/usage', (req, res) => {
    const rows = db
      .prepare(
        'SELECT a.id AS turnId,a.created_at AS at,u.input,u.output,u.cached FROM turn_usage u JOIN agent_turns a ON a.id=u.turn_id WHERE a.session_id=? ORDER BY a.created_at',
      )
      .all(req.params.session);
    res.json(rows);
  });
  router.get('/sessions/:session/verifications', (req, res) => {
    const rows = db
      .prepare('SELECT report FROM verification_runs WHERE session_id=? ORDER BY at DESC')
      .all(req.params.session);
    res.json(rows.map((r) => JSON.parse(String(r.report))));
  });
  router.get('/sessions/:session/verifications/images/:id', (req, res) => {
    const row = db
      .prepare(
        'SELECT i.image FROM verification_images i JOIN verification_runs r ON r.id=i.run_id WHERE r.session_id=? AND i.id=?',
      )
      .get(req.params.session, req.params.id);
    if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    res.type('png').send(Buffer.from(row.image as Uint8Array));
  });
  router.post('/sessions/:session/verifications/preview', body, async (req, res) => {
    const parsed = z
      .strictObject({
        url: z.url().max(2048),
        offset: z.number().int().min(0).max(1000000),
        clicks: z.array(z.string().min(1).max(300)).max(12),
      })
      .safeParse(req.body);
    if (!parsed.success || !allowedPreview(parsed.data.url, [webHost, apiHost]))
      return res.status(400).json({ error: { code: 'CAPTURE_URL' } });
    if (capturing) return res.status(409).json({ error: { code: 'CAPTURE_BUSY' } });
    capturing = true;
    try {
      res.json(await targetPreview(parsed.data.url, parsed.data.offset, parsed.data.clicks));
    } catch {
      res.status(400).json({ error: { code: 'PREVIEW_FAILED' } });
    } finally {
      capturing = false;
    }
  });
  router.post('/sessions/:session/verifications', body, async (req, res) => {
    const parsed = planSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'INVALID_REQUEST' } });
    const plan = parsed.data,
      hosts = [webHost, apiHost];
    if (
      !allowedPreview(plan.url, hosts) ||
      (plan.baseline &&
        (!allowedPreview(plan.baseline, hosts) ||
          new URL(plan.baseline).href === new URL(plan.url).href))
    )
      return res.status(400).json({ error: { code: 'CAPTURE_URL' } });
    const tree = db
      .prepare('SELECT base_commit FROM worktrees WHERE session_id=?')
      .get(req.params.session);
    if (!tree || tree.base_commit !== plan.base)
      return res.status(409).json({ error: { code: 'INVALID_STATE' } });
    if (capturing) return res.status(409).json({ error: { code: 'CAPTURE_BUSY' } });
    capturing = true;
    try {
      const { run, images } = await verify(plan);
      transaction(db, () => {
        db.prepare('INSERT INTO verification_runs VALUES(?,?,?,?,?)').run(
          run.id,
          req.params.session,
          run.at,
          JSON.stringify(plan),
          JSON.stringify(run),
        );
        for (const image of images)
          db.prepare('INSERT INTO verification_images VALUES(?,?,?)').run(
            image.id,
            run.id,
            image.bytes,
          );
      });
      res.status(201).json(run);
    } finally {
      capturing = false;
    }
  });
  router.get('/sessions/:session/captures', (req, res) =>
    res.json(
      db
        .prepare(
          'SELECT id,url,device,at FROM captures WHERE session_id=? ORDER BY at DESC,rowid DESC',
        )
        .all(req.params.session),
    ),
  );
  router.get('/sessions/:session/captures/:id/image', (req, res) => {
    const row = db
      .prepare('SELECT image FROM captures WHERE session_id=? AND id=?')
      .get(req.params.session, req.params.id);
    if (!row) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    res.type('png').send(Buffer.from(row.image as Uint8Array));
  });
  router.post('/sessions/:session/captures', body, async (req, res) => {
    const data = z.strictObject({ url: z.url().max(2048) }).safeParse(req.body);
    if (!data.success) return res.status(400).json({ error: { code: 'INVALID_REQUEST' } });
    const url = new URL(data.data.url);
    if (!allowedPreview(url.href, [webHost, apiHost]))
      return res.status(400).json({ error: { code: 'CAPTURE_URL' } });
    if (capturing) return res.status(409).json({ error: { code: 'CAPTURE_BUSY' } });
    capturing = true;
    let browser;
    try {
      browser = await chromium.launch({ channel: 'chrome', timeout: 10000 });
      const at = Date.now();
      const images: { id: string; device: string; image: Buffer }[] = [];
      for (const { name: device, width, height } of devices) {
        const ctx = await isolatedContext(browser, url, width, height);
        const page = await ctx.newPage();
        const response = await page.goto(url.href, { waitUntil: 'load', timeout: 12000 });
        if (!response?.ok() || new URL(page.url()).origin !== url.origin)
          throw new Error('capture');
        images.push({ id: randomUUID(), device, image: await page.screenshot({ timeout: 6000 }) });
        await ctx.close();
      }
      transaction(db, () => {
        for (const result of images)
          db.prepare('INSERT INTO captures VALUES(?,?,?,?,?,?)').run(
            result.id,
            req.params.session,
            url.href,
            result.device,
            at,
            result.image,
          );
      });
      res.status(201).json({ count: images.length });
    } catch {
      res.status(422).json({ error: { code: 'CAPTURE_FAILED' } });
    } finally {
      try {
        await browser?.close();
      } finally {
        capturing = false;
      }
    }
  });
  return router;
}
