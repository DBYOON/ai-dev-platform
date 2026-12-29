import { ThemeToggle } from '@/shared/theme';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { authPaths, sessionSchema, type Session } from '@ai/contracts';

type Action = 'restore' | 'activity' | 'login' | 'logout';
export function Auth({ children }: { children: (token: string) => ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState('');
  const flight = useRef<AbortController | null>(null);
  const lastActivity = useRef(0);
  const current = useRef<Session | null>(null);
  const request = useCallback(async (action: Action, code?: string) => {
    // 명시적인 로그아웃은 백그라운드 조회보다 우선합니다.
    if (flight.current && action !== 'logout') return;
    flight.current?.abort();
    const controller = new AbortController();
    flight.current = controller;
    const previous = current.current;
    const login = action === 'login',
      logout = action === 'logout';
    if (login || logout) setBusy(true);
    try {
      const headers = new Headers();
      if (login) headers.set('Content-Type', 'application/json');
      if (logout && previous) headers.set('X-CSRF-Token', previous.csrfToken);
      if (action === 'activity') headers.set('X-User-Activity', '1');
      let response = await fetch(
        login ? authPaths.exchange : logout ? authPaths.logout : authPaths.session,
        {
          method: login || logout ? 'POST' : 'GET',
          headers,
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
          ...(login ? { body: JSON.stringify({ code }) } : {}),
        },
      );
      // 개발 모드에서는 기존 세션을 먼저 복원하고, 만료된 경우에만 자동 로그인합니다.
      if (response.status === 401 && !login && !logout && import.meta.env.LOCAL_TEST_AUTO_LOGIN) {
        response = await fetch('/__local-test/login', {
          method: 'POST',
          headers: { 'X-Local-Test': '1' },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
      }
      if (response.status === 401 || (logout && response.ok)) {
        current.current = null;
        setSession(null);
        setMessage(
          login
            ? '코드가 올바르지 않거나 만료되었습니다.'
            : logout
              ? '로그아웃했습니다.'
              : previous
                ? '세션이 만료되었습니다. 다시 로그인하세요.'
                : '',
        );
        return;
      }
      if (!response.ok) throw new Error();
      const next = sessionSchema.parse(await response.json());
      if (controller.signal.aborted) return;
      current.current = next;
      setSession(next);
      setMessage('');
    } catch {
      if (controller.signal.aborted) return;
      if (!previous || previous.expiresAt <= Date.now()) {
        setSession(null);
        current.current = null;
      }
      setMessage(
        logout
          ? '로그아웃을 확인하지 못했습니다. 연결을 확인하고 다시 시도하세요.'
          : '세션을 확인하지 못했습니다. 서버 연결을 확인하세요.',
      );
    } finally {
      if (flight.current === controller) {
        setBusy(false);
        flight.current = null;
      }
    }
  }, []);
  useEffect(() => {
    const refresh = () => void request('restore');
    refresh();
    window.addEventListener('auth-required', refresh);
    return () => window.removeEventListener('auth-required', refresh);
  }, [request]);
  useEffect(() => {
    if (!session) return;
    // 다른 탭에서 로그아웃했거나 서버가 재시작되었는지 확인합니다.
    const refresh = () => void request('restore');
    const timer = setTimeout(refresh, Math.max(0, session.expiresAt - Date.now() + 100));
    const interval = setInterval(refresh, 60000);

    function activity() {
      if (!flight.current && Date.now() - lastActivity.current >= 30000) {
        lastActivity.current = Date.now();
        void request('activity');
      }
    }
    window.addEventListener('focus', refresh);
    window.addEventListener('pointerdown', activity);
    window.addEventListener('keydown', activity);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pointerdown', activity);
      window.removeEventListener('keydown', activity);
    };
  }, [session, request]);
  if (session)
    return (
      <>
        {!import.meta.env.LOCAL_TEST_AUTO_LOGIN && (
          <div className="account">
            <small>세션 만료 예정 {new Date(session.expiresAt).toLocaleTimeString('ko-KR')}</small>
            <button disabled={busy} onClick={() => void request('logout')}>
              로그아웃
            </button>
          </div>
        )}
        {message && <p role="alert">{message}</p>}
        {children(session.csrfToken)}
      </>
    );
  return (
    <main className="login">
      <ThemeToggle />
      <section>
        <span>
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
          >
            <rect x="4" y="10" width="16" height="11" rx="3" />
            <path d="M7 10V7a5 5 0 0 1 10 0v3M12 14v3" />
          </svg>
        </span>
        <h1>로컬 로그인</h1>
        <p>
          개발 서버를 실행한 터미널에서
          <br />
          일회용 코드를 복사해 입력하세요.
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const value = String(new FormData(form).get('code')).trim();
            form.reset();
            if (value) void request('login', value);
          }}
        >
          <label htmlFor="code">일회용 코드</label>
          <input
            id="code"
            name="code"
            type="password"
            required
            maxLength={128}
            placeholder="코드 붙여넣기"
            autoComplete="off"
            disabled={busy}
          />
          {message && <p role="status">{message}</p>}
          <button disabled={busy}>{busy ? '확인 중…' : '로그인'}</button>
        </form>
        <aside>
          코드는 5분간 유효하며 5회 틀리면 폐기됩니다.
          <br />
          터미널에서 <code>pnpm auth:code</code>로 재발급하세요.
        </aside>
      </section>
    </main>
  );
}
