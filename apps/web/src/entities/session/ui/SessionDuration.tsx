import { useState, useEffect } from 'react';
import type { AgentSession } from '@ai/contracts';

// 경과 시간은 대기 시간을 포함한 세션 수명이며, 종료 후에는 서버의 종료 시각으로 고정합니다.
export function SessionDuration({ session }: { session: AgentSession }) {
  const [now, setNow] = useState(Date.now);
  const finished = session.status === 'CLOSED' || session.status === 'ARCHIVED';
  const ticking = session.createdAt > 0 && session.endedAt === null && !finished;
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  const end = session.endedAt ?? (ticking ? now : null);
  const seconds = Math.max(0, Math.floor(((end ?? 0) - session.createdAt) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return (
    <span>
      {finished ? '총 소요 시간' : '경과 시간'}{' '}
      {end === null || !session.createdAt
        ? '기록 없음'
        : [hours && hours + '시간', (minutes || hours) && minutes + '분', (seconds % 60) + '초']
            .filter(Boolean)
            .join(' ')}
    </span>
  );
}
