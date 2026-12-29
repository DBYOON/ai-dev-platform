import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentSession, ProjectTest, VerificationRun, Requirement } from '@ai/contracts';
import { api } from '@/shared/api';

// 이전 실행 기록에서도 단계 이름을 읽을 수 있도록 표시용 명칭을 유지합니다.
const actions: Record<string, string> = {
  visible: '표시 확인',
  absent: '숨김 확인',
  count: '표시 개수',
  click: '클릭',
  fill: '입력',
  reload: '새로고침',
  style: '스타일 확인',
  text: '텍스트 일치',
  list: '목록 내용 일치',
  design: '디자인 이미지 비교',
  response: '클릭 후 GET 응답',
  url: '이동한 경로 확인',
  selected: '선택 상태 확인',
};

export function Verification({ session, token }: { session: AgentSession; token: string }) {
  const path = '/sessions/' + session.id,
    historyKey = ['verificationRuns', session.id];
  const client = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const history = useQuery({
    queryKey: historyKey,
    queryFn: () => api<VerificationRun[]>(path + '/verifications', token),
    refetchOnWindowFocus: true,
    refetchInterval: (q) =>
      q.state.data?.some((r) => r.playwright?.status === '실행 중') ? 1500 : 10000,
  });
  const requirement = useQuery({
    queryKey: ['requirements', session.ticketId],
    queryFn: () => api<Requirement[]>('/tickets/' + session.ticketId + '/requirements', token),
  });
  const text = requirement.data?.find((r) => r.version === session.requirementVersion)?.content;
  const list = useMutation({
    mutationFn: () =>
      api<{ tests: ProjectTest[]; detail: string }>(path + '/playwright/discover', token, 'POST'),
    onMutate: () => setSelected([]),
  });
  const execute = useMutation({
    mutationFn: () =>
      api<VerificationRun>(path + '/playwright/run', token, 'POST', { ids: selected }),
    onSuccess: (run) => {
      client.setQueryData<VerificationRun[]>(historyKey, (old = []) => [
        run,
        ...old.filter((r) => r.id !== run.id),
      ]);
    },
  });
  const active = history.data?.some((r) => r.playwright?.status === '실행 중');
  const busy = !!active || execute.isPending || list.isPending;
  const error = history.error ?? requirement.error ?? list.error ?? execute.error;
  return (
    <section className="verification">
      <h3>변경 검증</h3>
      {text && (
        <details>
          <summary>이 세션의 티켓 요구사항</summary>
          <pre>{text}</pre>
        </details>
      )}
      {session.status === 'ACTIVE' && (
        <fieldset>
          <legend>Playwright 테스트</legend>
          <p>현재 Worktree의 프로젝트 설정으로 테스트를 수집하고 실행합니다.</p>
          <button disabled={busy} onClick={() => list.mutate()}>
            {list.isPending ? '수집 중…' : '테스트 목록 불러오기'}
          </button>
          {list.data?.detail && <p role="status">{list.data.detail}</p>}
          {list.data?.tests.map((t) => (
            <label className="projectTestChoice" key={t.id}>
              <input
                type="checkbox"
                disabled={busy}
                checked={selected.includes(t.id)}
                onChange={(e) =>
                  setSelected(
                    e.target.checked ? [...selected, t.id] : selected.filter((id) => id !== t.id),
                  )
                }
              />
              <span>
                {t.title}
                <small>
                  {t.project && t.project + ' · '}
                  {t.file}
                </small>
              </span>
            </label>
          ))}
          {!!list.data?.tests.length && (
            <button disabled={busy || !selected.length} onClick={() => execute.mutate()}>
              {active ? '테스트 실행 중…' : '선택한 테스트 실행 (' + selected.length + ')'}
            </button>
          )}
        </fieldset>
      )}
      {error && <p role="alert">{error.message}</p>}
      {history.isPending && <p>검증 기록을 불러오는 중…</p>}
      {history.data?.map((run) => (
        <article key={run.id}>
          <h3>{run.title}</h3>
          <small>
            {new Date(run.at).toLocaleString()} · 기준 {run.base.slice(0, 8)}
          </small>
          {run.playwright ? (
            <>
              <p role="status">
                {run.playwright.status === '완료'
                  ? run.playwright.outcomes
                      .map((r) => r.status)
                      .filter((s, i, a) => a.indexOf(s) === i)
                      .map(
                        (s) =>
                          s +
                          ' ' +
                          run.playwright!.outcomes.filter((r) => r.status === s).length +
                          '건',
                      )
                      .join(' · ')
                  : run.playwright.status}
              </p>
              {run.playwright.detail && <pre>{run.playwright.detail}</pre>}
              {run.playwright.outcomes.map((t, i) => (
                <div className="testOutcome" key={i}>
                  <strong>
                    {t.status} · {t.title}
                  </strong>
                  <small className="testSource">
                    {t.project && t.project + ' · '}
                    {t.file}
                  </small>
                  {t.detail && <pre>{t.detail}</pre>}
                  {t.images.map((image) => (
                    <figure key={image.id}>
                      <figcaption>{image.name}</figcaption>
                      <a
                        href={'/api/v1' + path + '/verifications/images/' + image.id}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <img
                          alt={image.name}
                          src={'/api/v1' + path + '/verifications/images/' + image.id}
                        />
                      </a>
                    </figure>
                  ))}
                </div>
              ))}
            </>
          ) : (
            <LegacyResult path={path + '/verifications'} run={run} />
          )}
        </article>
      ))}
      <details>
        <summary>이전 캡처 보기</summary>
        <PreviousCaptures session={session.id} token={token} />
      </details>
    </section>
  );
}
function PreviousCaptures({ session, token }: { session: string; token: string }) {
  const path = '/sessions/' + session + '/captures';
  const captures = useQuery({
    queryKey: ['previousCaptures', session],
    queryFn: () => api<{ id: string; device: string; at: number }[]>(path, token),
  });
  if (captures.error) return <p role="alert">{captures.error.message}</p>;
  if (!captures.data?.length)
    return <p>{captures.isPending ? '불러오는 중…' : '저장된 이전 캡처가 없습니다.'}</p>;
  return (
    <ul>
      {captures.data.map((c) => (
        <li key={c.id}>
          <a href={'/api/v1' + path + '/' + c.id + '/image'} target="_blank" rel="noreferrer">
            {new Date(c.at).toLocaleString()} · {c.device}
          </a>
        </li>
      ))}
    </ul>
  );
}
function LegacyResult({ run, path }: { run: VerificationRun; path: string }) {
  return (
    <>
      {' '}
      {[...new Set(run.views.map((v) => v.device))].map((device) => (
        <section key={device}>
          <h4>
            {device} · {run.views.find((v) => v.device === device && v.side === 'TO-BE')?.status}
          </h4>
          <div className="capture-gallery">
            {run.referenceImage && (
              <figure>
                <figcaption>기준 디자인</figcaption>
                <img
                  style={{ maxWidth: '100%' }}
                  alt="기준 디자인"
                  src={'/api/v1' + path + '/images/' + run.referenceImage}
                />
              </figure>
            )}

            {run.views
              .filter((v) => v.device === device)
              .map((v) => (
                <div key={v.side}>
                  <b>
                    {v.side} · {v.status}
                  </b>
                  <ol>
                    {v.rows.map((r, i) => (
                      <li key={i}>
                        <strong>
                          {actions[r.stage as keyof typeof actions] ?? r.stage} · {r.status}
                        </strong>
                        <div>기대 {r.expected}</div>
                        <div>실제 {r.actual}</div>
                      </li>
                    ))}
                  </ol>
                  {v.image && (
                    <a
                      href={'/api/v1' + path + '/images/' + v.image}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <img
                        src={'/api/v1' + path + '/images/' + v.image}
                        alt={device + ' ' + v.side + ' 검증 영역'}
                      />
                    </a>
                  )}
                </div>
              ))}
          </div>
        </section>
      ))}
    </>
  );
}
