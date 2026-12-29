import { projectTestRoutes } from './projectTestRoutes.ts';
import { featureRoutes } from './features.ts';
import { type Chat, createChat } from './chat.ts';
import { sessionRoutes } from './sessions.ts';
import { projectRoutes } from './projects.ts';
import type { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { authPaths, exchangeSchema, healthPath, healthSchema } from '@ai/contracts';
import { cookieId, matches, type Auth } from './auth.ts';

const cookieName = 'ai_dashboard_sid';
const cookieOptions = { httpOnly: true, sameSite: 'strict', path: '/' } as const;
function reject(res: express.Response, status: number, code: string) {
  res.status(status).json({ error: { code } });
}

export function createApp(
  auth: Auth,
  webHost: string,
  apiHost: string,
  db: DatabaseSync,
  root?: string,
  chat: Chat = createChat(db, root),
): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const origin = req.get('Origin');
    const site = req.get('Sec-Fetch-Site');
    const change = !['GET', 'HEAD'].includes(req.method);
    // Vite 프록시는 브라우저의 Host를 그대로 전달합니다.
    if (
      (req.headers.host !== webHost && req.headers.host !== apiHost) ||
      ((change || origin !== undefined) && origin !== 'http://' + webHost) ||
      (site && site !== 'same-origin' && site !== 'none')
    ) {
      return reject(res, 403, 'UNTRUSTED_REQUEST');
    }
    next();
  });
  app.post(authPaths.exchange, express.json({ limit: '1kb', inflate: false }), (req, res) => {
    const input = exchangeSchema.safeParse(req.body);
    if (!req.is('application/json') || !input.success) return reject(res, 400, 'INVALID_REQUEST');
    const id = auth.exchange(input.data.code);
    if (!id) return reject(res, 401, 'INVALID_CODE');
    res.cookie(cookieName, id, { ...cookieOptions, secure: req.secure }).json(auth.read(id));
  });
  // 로그인만 공개하고 이후에 추가될 경로에도 기본적으로 인증을 적용합니다.
  app.use((req, res, next) => {
    const id = cookieId(req.headers.cookie);
    const session = auth.read(id);
    if (!session) return reject(res, 401, 'AUTH_REQUIRED');
    if (
      !['GET', 'HEAD'].includes(req.method) &&
      !matches(req.get('X-CSRF-Token') ?? '', session.csrfToken)
    ) {
      return reject(res, 403, 'CSRF_REJECTED');
    }
    res.locals.id = id;
    next();
  });
  app.get(authPaths.session, (req, res) => {
    // 자동 복구 및 만료 확인 요청만으로는 세션이 연장되지 않습니다.
    const session = auth.read(res.locals.id, req.get('X-User-Activity') === '1');
    if (!session) return reject(res, 401, 'AUTH_REQUIRED');
    res.json(session);
  });
  app.post(authPaths.logout, (req, res) => {
    auth.revoke(res.locals.id);
    res.clearCookie(cookieName, { ...cookieOptions, secure: req.secure }).sendStatus(204);
  });
  app.get(healthPath, (_req, res) => {
    res.json(healthSchema.parse({ status: 'ok', service: 'ai-dashboard', version: 'v1' }));
  });
  app.use('/api/v1', chat.router);
  app.use('/api/v1', projectTestRoutes(db, root));
  app.use('/api/v1', featureRoutes(db, webHost, apiHost));
  // Jira 삭제 응답을 기다리는 동안 해당 티켓에 새 작업 세션이 열리지 않게 합니다.
  const deleting = new Set<string>();
  app.post('/api/v1/tickets/:id/sessions', (req, res, next) => {
    if (deleting.has(req.params.id)) return reject(res, 409, 'TICKET_SAVING');
    next();
  });
  app.use('/api/v1', sessionRoutes(db, root));
  app.use('/api/v1', projectRoutes(db, deleting));
  app.use((_req, res) => reject(res, 404, 'NOT_FOUND'));
  // JSON 파싱 실패 시 본문이나 스택을 노출하지 않습니다.
  const onError: express.ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) return _next(error);
    const status =
      error.status === 413 ? 413 : error.status === 415 ? 415 : error.status === 400 ? 400 : 500;
    reject(res, status, status === 500 ? 'INTERNAL_ERROR' : 'INVALID_REQUEST');
  };
  app.use(onError);
  return app;
}
