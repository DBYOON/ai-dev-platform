import { Verification } from '@/features/run-project-tests';
import { useState, useEffect } from 'react';
import {
  type AgentSession,
  type ChangeList,
  type ChangedFile,
  type HistoryEntry,
  sessionLabels,
} from '@ai/contracts';
import { api } from '@/shared/api';
import './results.css';

const states: Record<string, string> = {
  ...sessionLabels,
  ACCEPTED: '요청 접수',
  RUNNING: '실행 중',
  COMPLETED: '완료',
  FAILED: '실패',
  INTERRUPTING: '중단 요청',
  INTERRUPTED: '중단됨',
  UNKNOWN: '결과 확인 필요',
};
const readable = (s: string) =>
  s
    .split(' · ')
    .map((word) => states[word] ?? word)
    .join(' · ');
const message = (e: unknown) => (e instanceof Error ? e.message : '조회에 실패했습니다.');

export function Results({ session, token }: { session: AgentSession; token: string }) {
  const [tab, setTab] = useState<'diff' | 'history' | 'capture'>('diff');
  const [list, setList] = useState<ChangeList | null>(null);
  const [selected, select] = useState<ChangedFile | null>(null);
  const [detail, setDetail] = useState<{ patch: string; binary: boolean; limited: boolean } | null>(
    null,
  );
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [error, setError] = useState('');
  const [busy, loading] = useState(true);
  const [revision, reload] = useState(0);
  const path = '/sessions/' + session.id;
  useEffect(() => {
    let active = true;
    loading(true);
    setError('');
    setDetail(null);
    select(null);
    setList(null);
    async function load() {
      if (tab === 'capture') return;
      if (tab === 'history') {
        const result = await api<HistoryEntry[]>(path + '/history', token);
        if (active) setHistory(result);
      } else {
        const result = await api<ChangeList>(path + '/changes', token);
        if (active) {
          setList(result);
          select(result.files[0] ?? null);
        }
      }
    }
    load()
      .catch((e) => {
        if (active) setError(message(e));
      })
      .finally(() => {
        if (active) loading(false);
      });
    return () => {
      active = false;
    };
  }, [tab, revision, token, path]);
  useEffect(() => {
    let active = true;
    setDetail(null);
    if (selected) {
      const query = new URLSearchParams({
        path: selected.path,
        untracked: selected.status === '미추적' ? '1' : '0',
      });
      api<{ patch: string; limited: boolean; binary: boolean }>(path + '/diff?' + query, token)
        .then((v) => {
          if (active) setDetail(v);
        })
        .catch((e) => {
          if (active) setError(message(e));
        });
    }
    return () => {
      active = false;
    };
  }, [selected, path, token]);
  return (
    <div className="results">
      <div className="line">
        <h2>작업 결과</h2>
        <button onClick={() => reload((n) => n + 1)}>새로고침</button>
      </div>
      <div className="resultTabs">
        {(['diff', 'history', 'capture'] as const).map((t) => (
          <button key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>
            {t === 'diff' ? 'Git Diff' : t === 'history' ? '작업 이력' : '변경 검증'}
          </button>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {tab === 'capture' ? (
        <Verification key={session.id + revision} session={session} token={token} />
      ) : busy ? (
        <p>불러오는 중…</p>
      ) : tab === 'history' ? (
        <ol>
          {history.map((e, i) => (
            <li key={i}>
              <small>{new Date(e.time).toLocaleString('ko-KR')}</small>
              <b>{e.label}</b>
              <div>{readable(e.detail)}</div>
            </li>
          ))}
          {!history.length && !error && <li>기록된 작업이 없습니다.</li>}
        </ol>
      ) : (
        list && (
          <>
            <small>
              {list.source === 'commit' ? '정리 시점' : '현재 작업 폴더'} · {list.branch} · 기준{' '}
              <code title={list.base}>{list.base.slice(0, 12)}</code>
            </small>
            <h3>변경 파일 {list.files.length}개</h3>
            {!list.files.length && <p>기준 커밋과 동일합니다.</p>}
            {list.files.map((f) => (
              <button
                className="file"
                key={f.status + f.path}
                aria-pressed={selected === f}
                onClick={() => {
                  setError('');
                  select(f);
                }}
              >
                <b>{f.status}</b>
                <code>{f.path}</code>
                <small>
                  {f.binary ? '바이너리' : f.limited ? '큰 파일' : `+${f.added} −${f.removed}`}
                </small>
              </button>
            ))}
            {selected && (
              <>
                <h3>{selected.path}</h3>
                {detail ? (
                  <>
                    {detail.binary && <p>바이너리 파일입니다.</p>}
                    {detail.limited && <p>표시 용량을 초과했습니다.</p>}
                    {detail.patch ? (
                      <pre>
                        {detail.patch.split('\n').map((line, i) => (
                          <div key={i} data-line={line[0]}>
                            {line || ' '}
                          </div>
                        ))}
                      </pre>
                    ) : (
                      !detail.binary && !detail.limited && <p>표시할 텍스트 변경이 없습니다.</p>
                    )}
                  </>
                ) : (
                  !error && <p>변경 내용 조회 중…</p>
                )}
              </>
            )}
          </>
        )
      )}
    </div>
  );
}
