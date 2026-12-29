import express from 'express';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectTest, ProjectTestReport, VerificationRun } from '@ai/contracts';
import { z } from 'zod';
import { transaction } from './database.ts';
import { checkedDirectory } from './sessions.ts';
import { SessionError } from './worktree.ts';
import { discoverProjectTests, runProjectTests } from './projectTests.ts';

const selection = z.strictObject({
  ids: z
    .array(z.string().regex(/^[0-9a-f]{64}$/))
    .min(1)
    .max(500),
});
function description(error: unknown) {
  return error instanceof Error
    ? error.message.slice(0, 6000)
    : '테스트 실행 상태를 확인할 수 없습니다.';
}
function summary({ id, title, file, project }: ProjectTest) {
  return { id, title, file, project };
}

export function projectTestRoutes(db: DatabaseSync, root?: string): express.Router {
  const router = express.Router();
  const busy = new Set<string>();
  const catalogs = new Map<string, Awaited<ReturnType<typeof discoverProjectTests>>>();
  // 재시작 후 이전 프로세스의 미확정 실행을 자동으로 재전송하지 않습니다.
  db.prepare(
    `UPDATE verification_runs SET report=json_set(report,'$.playwright.status','실행 불가',
    '$.playwright.detail','서버가 재시작되어 결과를 확인할 수 없습니다.')
    WHERE json_extract(report,'$.playwright.status')='실행 중'`,
  ).run();
  router.post('/sessions/:id/playwright/discover', async (req, res) => {
    const id = req.params.id;
    if (busy.has(id)) return res.status(409).json({ error: { code: 'TEST_BUSY' } });
    busy.add(id);
    catalogs.delete(id);
    try {
      const cwd = await checkedDirectory(db, id, root);
      const tests = await discoverProjectTests(cwd);
      catalogs.set(id, tests);
      res.json({
        tests: tests.map(summary),
        detail: tests.length ? '' : '실행할 Playwright 테스트가 없습니다.',
      });
    } catch (e) {
      if (e instanceof SessionError)
        return res.status(e.status).json({ error: { code: e.message } });
      res.json({ tests: [], detail: description(e) });
    } finally {
      busy.delete(id);
    }
  });
  router.post('/sessions/:id/playwright/run', express.json({ limit: '48kb' }), async (req, res) => {
    const id = req.params.id;
    const input = selection.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: { code: 'INVALID_REQUEST' } });
    if (busy.has(id)) return res.status(409).json({ error: { code: 'TEST_BUSY' } });
    const ids = new Set(input.data.ids);
    const selected = (catalogs.get(id) ?? []).filter((t) => ids.has(t.id));
    if (selected.length !== ids.size)
      return res.status(409).json({ error: { code: 'TEST_SELECTION' } });
    busy.add(id);
    try {
      const cwd = await checkedDirectory(db, id, root);
      const tree = db.prepare('SELECT base_commit FROM worktrees WHERE session_id=?').get(id)!;
      const state: ProjectTestReport = {
        selected: selected.map(summary),
        status: '실행 중',
        outcomes: [],
        detail: '',
      };
      const run: VerificationRun = {
        id: randomUUID(),
        at: Date.now(),
        base: String(tree.base_commit),
        url: '',
        views: [],
        title:
          selected.length === 1
            ? selected[0]!.title
            : 'Playwright 테스트 ' + selected.length + '개',
        playwright: state,
      };
      db.prepare('INSERT INTO verification_runs VALUES(?,?,?,?,?)').run(
        run.id,
        id,
        run.at,
        JSON.stringify({ ids: [...ids] }),
        JSON.stringify(run),
      );
      // HTTP 연결과 독립적으로 결과를 저장해 탭을 닫았다 열어도 같은 실행을 조회합니다.
      res.status(202).json(run);
      const save = () =>
        db
          .prepare('UPDATE verification_runs SET report=? WHERE id=?')
          .run(JSON.stringify(run), run.id);
      try {
        const result = await runProjectTests(cwd, selected);
        state.status = result.blocked ? '실행 불가' : '완료';
        state.detail = result.detail;
        state.outcomes = result.outcomes;
        transaction(db, () => {
          for (const image of result.images)
            db.prepare('INSERT INTO verification_images VALUES(?,?,?)').run(
              image.id,
              run.id,
              image.bytes,
            );
          save();
        });
      } catch (error) {
        state.status = '실행 불가';
        state.detail = description(error);
        save();
      }
    } catch (error) {
      if (res.headersSent) return;
      if (error instanceof SessionError)
        return res.status(error.status).json({ error: { code: error.message } });
      throw error;
    } finally {
      busy.delete(id);
    }
  });
  return router;
}
