import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { Ticket } from '@ai/contracts';
import { api } from '@/shared/api';
import { jiraTicketColor } from '@/entities/ticket';
import './overview.css';

type Overview = {
  usage: { id: string; title: string; input: number; output: number; cached: number | null }[];
  limits: {
    primaryReset: number | null;
    secondaryReset: number | null;
    primaryPct: number;
    secondaryPct: number | null;
    at: number;
  } | null;
};
const formatDay = (day: Date) =>
  [
    day.getFullYear(),
    String(day.getMonth() + 1).padStart(2, '0'),
    String(day.getDate()).padStart(2, '0'),
  ].join('-');
export function ProjectOverview({
  project,
  token,
  tickets,
}: {
  project: string;
  token: string;
  tickets: Ticket[];
}) {
  const [view, setView] = useState<'일정' | '사용량'>('일정');
  const path = '/projects/' + project;
  const { data, error } = useQuery({
    queryKey: ['overview', project],
    queryFn: () => api<Overview>(path + '/overview', token),
    refetchInterval: 10000,
  });
  const [cursor, setCursor] = useState(() => new Date());
  const monthStart = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
  const monthLength = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate();
  const weeks = Array.from(
    { length: Math.ceil((monthStart.getDay() + monthLength) / 7) },
    (_, week) =>
      Array.from({ length: 7 }, (_, weekday) =>
        formatDay(
          new Date(
            cursor.getFullYear(),
            cursor.getMonth(),
            1 - monthStart.getDay() + week * 7 + weekday,
          ),
        ),
      ),
  );
  const ranges = tickets.flatMap((ticket) => {
    const start = ticket.startAt ?? ticket.dueAt;
    const end = ticket.dueAt ?? ticket.startAt;
    if (!ticket.jiraIssueKey || !start || !end) return [];
    const label = [
      ticket.jiraIssueKey,
      ticket.startAt && '시작 ' + ticket.startAt,
      ticket.dueAt && '마감 ' + ticket.dueAt,
    ]
      .filter(Boolean)
      .join(' · ');
    return [{ key: ticket.jiraIssueKey, start, end, label }];
  });
  const today = new Date();
  const weekEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 6);
  const upcoming = tickets
    .filter(
      (t) =>
        t.status !== 'DONE' &&
        t.dueAt &&
        t.dueAt >= formatDay(today) &&
        t.dueAt <= formatDay(weekEnd),
    )
    .sort((a, b) => a.dueAt!.localeCompare(b.dueAt!));
  function move(direction: number) {
    setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + direction, 1));
  }
  return (
    <section className="overview">
      <div className="line">
        <h2>프로젝트 현황</h2>
      </div>
      <div className="resultTabs">
        {(['일정', '사용량'] as const).map((v) => (
          <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>
            {v}
          </button>
        ))}
      </div>
      {error && <p role="alert">{error.message}</p>}
      {view === '일정' && (
        <>
          <section>
            <div className="line">
              <h3>일정</h3>
              <div className="calendar-controls">
                <button onClick={() => move(-1)} aria-label="이전 기간">
                  ←
                </button>{' '}
                <button onClick={() => setCursor(new Date())}>오늘</button>{' '}
                <button onClick={() => move(1)} aria-label="다음 기간">
                  →
                </button>
              </div>
            </div>
            <div className="line">
              <b>
                {cursor.getFullYear()}년 {cursor.getMonth() + 1}월
              </b>
            </div>
            <div className="calendar-scroll" role="region" aria-label="일정 달력" tabIndex={0}>
              <div className="calendar">
                {'일월화수목금토'.split('').map((x) => (
                  <small key={x}>{x}</small>
                ))}
                {weeks.map((days) => {
                  // 주 경계에서 막대를 나누고, 같은 날짜에 겹치는 티켓만 다른 줄에 배치합니다.
                  const occupiedDays: number[] = [];
                  return (
                    <div className="calendar-week" key={days[0]}>
                      {days.map((day) => (
                        <small key={day} data-today={day === formatDay(today)}>
                          {Number(day.slice(-2))}
                        </small>
                      ))}
                      {ranges.map(({ key, start, end, label }) => {
                        const from = days.findIndex((day) => day >= start && day <= end);
                        if (from < 0) return null;
                        const after = days.findIndex((day) => day > end);
                        const to = after < 0 ? 6 : after - 1;
                        const mask = ((1 << (to - from + 1)) - 1) << from;
                        let lane = occupiedDays.findIndex((used) => !(used & mask));
                        if (lane < 0) lane = occupiedDays.length;
                        occupiedDays[lane] = (occupiedDays[lane] ?? 0) | mask;
                        return (
                          <span
                            key={key}
                            className="calendar-range"
                            role="img"
                            aria-label={label}
                            title={label}
                            style={{
                              ...jiraTicketColor(key),
                              gridColumn: `${from + 1} / ${to + 2}`,
                              gridRow: lane + 2,
                            }}
                          />
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
          <section>
            <h3>7일 이내 마감</h3>
            {upcoming.length === 0 && <p>예정된 마감이 없습니다.</p>}
            {upcoming.map((t) => (
              <p key={t.id}>
                {t.dueAt} · {t.title}
              </p>
            ))}
          </section>
        </>
      )}
      {view === '사용량' && (
        <section>
          <h3>AI 사용량</h3>
          {data?.limits ? (
            <p>
              계정 기본 한도 사용 {data.limits.primaryPct}%{' '}
              {data.limits.secondaryPct !== null &&
                ' · 보조 한도 사용 ' + data.limits.secondaryPct + '%'}{' '}
              · {new Date(data.limits.at).toLocaleString()} 기준
              {data.limits.primaryReset && (
                <>
                  {' '}
                  · 기본 한도 초기화 {new Date(data.limits.primaryReset * 1000).toLocaleString()}
                </>
              )}
              {data.limits.secondaryReset && (
                <>
                  {' '}
                  · 보조 한도 초기화 {new Date(data.limits.secondaryReset * 1000).toLocaleString()}
                </>
              )}
            </p>
          ) : (
            <p>계정 한도 수신 대기</p>
          )}
          {data?.usage.length ? (
            data.usage.map((u) => (
              <div key={u.id}>
                {u.title} · {u.id.slice(0, 8)}{' '}
                <meter
                  min={0}
                  max={Math.max(1, ...data.usage.map((x) => x.input + x.output))}
                  value={u.input + u.output}
                />{' '}
                입력 {u.input.toLocaleString()} · 출력 {u.output.toLocaleString()} 토큰{' '}
                {u.cached !== null && <> · 캐시 입력 {u.cached.toLocaleString()}</>}
              </div>
            ))
          ) : (
            <p>기록된 토큰 사용량이 없습니다.</p>
          )}
        </section>
      )}
    </section>
  );
}
