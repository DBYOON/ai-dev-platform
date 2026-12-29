import type { Ticket } from '@ai/contracts';

const dayMs = 86400000;

export function TicketDeadline({ ticket, today }: { ticket: Ticket; today: Date }) {
  if (!ticket.dueAt) return null;
  // 로컬 달력의 연·월·일만 사용해 자정과 일광절약시간 전환에도 남은 일수를 유지합니다.
  const current = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) / dayMs;
  const end = Date.parse(ticket.dueAt) / dayMs;
  const remaining = end - current;
  const done = ticket.status === 'DONE';
  const label = done
    ? '완료'
    : remaining < 0
      ? `${-remaining}일 초과`
      : remaining === 0
        ? '오늘 마감'
        : `D−${remaining}`;
  // 시작일을 모르면 전체 일정의 경과율을 추정하지 않고, 마감 직전 7일만 표시합니다.
  const start = ticket.startAt ? Date.parse(ticket.startAt) / dayMs : end - 7;
  const ratio = current >= end ? 1 : current <= start ? 0 : (current - start) / (end - start);
  const basis = ticket.startAt ? '시작일부터 마감일까지' : '마감 전 7일 기준';
  const tone = done ? 'done' : remaining < 0 ? 'late' : remaining <= 3 ? 'near' : 'scheduled';
  return (
    <div className="ticketDeadline" data-tone={tone} title={basis + ' · ' + label}>
      <div className="deadlineTrack" aria-hidden="true">
        <div style={{ width: (done ? 100 : ratio * 100) + '%' }} />
      </div>
      <small>
        {!done && !ticket.startAt && '7일 기준 · '}
        {label}
      </small>
    </div>
  );
}
