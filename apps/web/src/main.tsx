import { initializeTheme } from './ThemeToggle';
import { WorkspaceState } from './workspaceState';
import { Workspace } from './Workspace';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { healthPath, type Health } from '@ai/contracts';
import { checkHealth } from './health';
import './style.css';
import { Auth } from './Auth';

const icons = {
  web: 'M3 4H21V18H3Z M3 9H21 M7 6.5h.2 M10 6.5h.2 M9 21H15',
  api: 'M3 3H21V10H3Z M3 14H21V21H3Z M7 6.5h1 M7 17.5h1',
  retry: 'M20 10a8 8 0 1 0-1.5 7 M20 4v6h-6',
  ok: 'm6 12 4 4 8-8',
  error: 'M12 6v7 M12 17v.2',
  loading: 'M6 12h.2 M12 12h.2 M18 12h.2',
};
function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icons[name]} />
    </svg>
  );
}
type Result =
  { state: 'loading' } | { state: 'ok'; data: Health } | { state: 'error'; reason: string };

function App() {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<Result>({ state: 'loading' });
  useEffect(() => {
    // 화면을 떠난 후 이전 요청이 상태를 덮어쓰지 않도록 취소합니다.
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(5000);
    checkHealth(AbortSignal.any([controller.signal, timeout]))
      .then((data) => {
        if (!controller.signal.aborted) setResult({ state: 'ok', data });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const reason = timeout.aborted
          ? '5초 안에 응답이 없습니다.'
          : error instanceof Error && error.message.startsWith('API 응답 오류')
            ? error.message
            : 'API 응답을 확인할 수 없습니다.';
        setResult({ state: 'error', reason });
      });
    return () => controller.abort();
  }, [attempt]);
  const state = result.state;
  return (
    <>
      <main className={state}>
        <div className="heading">
          <h1>개발 환경 연결 확인</h1>
          <button
            disabled={state === 'loading'}
            onClick={() => {
              setResult({ state: 'loading' });
              retry((n) => n + 1);
            }}
          >
            <Icon name="retry" />
            다시 확인
          </button>
        </div>
        <section>
          <div className="diagram">
            <div>
              <span>
                <Icon name="web" />
              </span>
              <b>웹 클라이언트</b>
              <code>{location.host}</code>
            </div>
            <i>
              <Icon name={state} />
            </i>
            <div>
              <span>
                <Icon name="api" />
              </span>
              <b>API 서버</b>
              <code>{healthPath}</code>
            </div>
          </div>
          <footer role="status">
            <div>
              <em />
              {result.state === 'ok'
                ? '웹과 API 서버가 연결되었습니다.'
                : result.state === 'loading'
                  ? '연결 확인 중…'
                  : result.reason + ' 서버 실행 상태를 확인하세요.'}
            </div>
            {result.state === 'ok' && (
              <code>
                {result.data.service} / {result.data.version}
              </code>
            )}
          </footer>
        </section>
      </main>
    </>
  );
}
initializeTheme();
createRoot(document.getElementById('root')!).render(
  <Auth>
    {(token) => (
      <WorkspaceState key={token}>
        <Workspace token={token} health={<App />} />
      </WorkspaceState>
    )}
  </Auth>,
);
