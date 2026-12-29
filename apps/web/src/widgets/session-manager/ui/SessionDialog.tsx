import { SessionDuration } from '@/entities/session';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { sessionList } from '@/entities/session';
import { useState, useRef, useEffect } from 'react';
import { type Ticket, type AgentSession, sessionLabels, sessionErrors } from '@ai/contracts';
import { api } from '@/shared/api';
import './sessions.css';

type Props = {
  ticket: Ticket;
  token: string;
  onOpen: (session: AgentSession) => void;
};
type Action = { kind: 'close' | 'cleanup'; session: AgentSession };
const message = (e: unknown) => (e instanceof Error ? e.message : '세션을 확인하지 못했습니다.');
const preparing = (s: AgentSession) => ['CREATED', 'PREPARING', 'RECOVERING'].includes(s.status);

export function SessionManager({ ticket, token, onOpen }: Props) {
  const client = useQueryClient();
  const list = useQuery({
    ...sessionList(token),
    refetchInterval: (query) =>
      query.state.data?.some((s) => s.ticketId === ticket.id && preparing(s)) ? 750 : false,
  });
  const sessions = (list.data ?? []).filter((s) => s.ticketId === ticket.id);
  const loading = list.isLoading;
  const [names, setNames] = useState<string[]>([]);
  const [branch, pick] = useState('');
  const [confirm, ask] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setError] = useState('');
  const error = actionError || (list.error ? message(list.error) : '');
  const [gitError, setGitError] = useState('');
  const [revision, refresh] = useState(0);
  const [copied, copy] = useState('');
  const route = '/tickets/' + ticket.id;
  const creationKey = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    api<{ current: string; names: string[] }>(route + '/branches', token)
      .then((result) => {
        if (!active) return;
        setNames(result.names);
        pick((previous) => (result.names.includes(previous) ? previous : result.current));
        setGitError(result.names.length ? '' : sessionErrors.NO_BRANCH!);
      })
      .catch((e) => {
        if (active) {
          setGitError(message(e));
          setNames([]);
          pick('');
        }
      });
    return () => {
      active = false;
    };
  }, [route, token, revision]);
  function reload() {
    setError('');
    void client.invalidateQueries({ queryKey: sessionList(token).queryKey });
    refresh((n) => n + 1);
  }
  async function run(action: 'create' | 'check' | 'close' | 'cleanup', s?: AgentSession) {
    if (busy) return;
    setBusy(true);
    setError('');
    ask(null);
    try {
      if (action === 'create') {
        creationKey.current ??= crypto.randomUUID();
        await api(route + '/sessions', token, 'POST', {
          agent: 'codex',
          baseBranch: branch,
          revision: ticket.revision,
          clientRequestId: creationKey.current,
        });
        creationKey.current = null;
      } else if (action === 'cleanup' && s?.worktree) {
        await api('/worktrees/' + s.worktree.id + '/cleanup', token, 'POST', {
          confirm: true,
          branch: s.worktree.branch,
        });
      } else if (s) {
        await api('/sessions/' + s.id + '/' + action, token, 'POST', {});
      }
      reload();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      copy(path);
    } catch {
      setError('경로를 선택해 직접 복사하세요.');
    }
  }
  return (
    <div className="sessions sessionManager">
      <h2>세션 관리</h2>
      <div className="sessionTitle">
        <code>#{ticket.number}</code> {ticket.title}
      </div>
      {confirm ? (
        <div className="confirmation">
          <h3>{confirm.kind === 'close' ? '세션을 종료할까요?' : '작업 폴더를 제거할까요?'}</h3>
          <p>
            {confirm.kind === 'close'
              ? '세션은 종료되고 작업 폴더와 브랜치는 그대로 남습니다.'
              : '변경 파일이 없는 작업 폴더만 제거합니다. Git 브랜치와 커밋은 유지됩니다.'}
          </p>
          <code>{confirm.session.worktree?.branch ?? confirm.session.id}</code>
          <code>{confirm.session.worktree?.path}</code>
          <div className="actions">
            <button onClick={() => ask(null)}>취소</button>
            <button className="danger" onClick={() => run(confirm.kind, confirm.session)}>
              {confirm.kind === 'close' ? '종료 확인' : '정리 확인'}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="sessionStart">
            <label>
              기준 브랜치
              <select
                value={branch}
                disabled={!names.length || busy}
                onChange={(e) => {
                  pick(e.target.value);
                  creationKey.current = null;
                }}
              >
                {!names.length && <option>선택 가능한 브랜치 없음</option>}
                {names.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
            <button
              className="primary"
              disabled={loading || busy || !branch || sessions.some(preparing)}
              onClick={() => run('create')}
            >
              ＋ 세션 생성
            </button>
          </div>
          <small>
            선택한 브랜치의 최신 커밋으로 새 브랜치와 작업 폴더를 만듭니다. 커밋하지 않은 변경은
            포함되지 않습니다. 채팅에서 전송할 때만 Codex가 실행됩니다.
          </small>
          {gitError && <p role="alert">{gitError}</p>}
          <div className="line sessionListHeading">
            <h3>작업 세션 · {sessions.length}</h3>
            <button disabled={busy} onClick={reload}>
              새로고침
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
          {busy && <p role="status">요청을 처리하고 있습니다…</p>}
          {!loading && !sessions.length && (
            <div className="sessionEmpty">아직 생성한 세션이 없습니다.</div>
          )}
          {sessions.map((s) => {
            const tree = s.worktree;
            const closed = s.status === 'CLOSED';
            const removed = !!tree?.removedAt;
            return (
              <article key={s.id}>
                <div className="line">
                  <b data-state={s.status}>{sessionLabels[s.status]}</b>
                  <small>
                    {new Date(s.createdAt).toLocaleString('ko-KR')} ·{' '}
                    <SessionDuration session={s} />
                  </small>
                </div>
                <dl>
                  <dt>기준</dt>
                  <dd>
                    {s.baseBranch}{' '}
                    {tree && <code title={tree.baseCommit}>{tree.baseCommit.slice(0, 10)}</code>}
                  </dd>
                  <dt>요구사항</dt>
                  <dd>{s.requirementVersion ? 'v' + s.requirementVersion : '없음'}</dd>
                  {tree && (
                    <>
                      <dt>브랜치</dt>
                      <dd>
                        <code>{tree.branch}</code>
                      </dd>
                      <dt>작업 폴더</dt>
                      <dd>{removed ? '정리 완료' : <code>{tree.path}</code>}</dd>
                    </>
                  )}
                </dl>
                {s.errorCode && <p role="alert">{sessionErrors[s.errorCode] ?? s.errorCode}</p>}
                {preparing(s) ? (
                  <small role="status">작업 공간을 확인하고 있습니다…</small>
                ) : (
                  <div className="sessionButtons">
                    <button className="primary" disabled={busy} onClick={() => onOpen(s)}>
                      세션 열기
                    </button>
                    {tree && !removed && (
                      <button onClick={() => copyPath(tree.path)}>
                        {copied === tree.path ? '복사됨' : '경로 복사'}
                      </button>
                    )}
                    {!closed && tree && !removed && (
                      <button disabled={busy} onClick={() => run('check', s)}>
                        연결 확인
                      </button>
                    )}
                    {!closed && (
                      <button disabled={busy} onClick={() => ask({ kind: 'close', session: s })}>
                        세션 종료
                      </button>
                    )}
                    {closed && tree && !removed && (
                      <button
                        className="danger"
                        disabled={busy}
                        onClick={() => ask({ kind: 'cleanup', session: s })}
                      >
                        작업 공간 정리
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </>
      )}
    </div>
  );
}
