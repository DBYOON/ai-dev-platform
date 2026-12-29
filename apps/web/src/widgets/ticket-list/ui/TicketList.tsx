import { type Ticket, statuses, priorities } from '@ai/contracts';
import { TicketDeadline, jiraTicketColor } from '@/entities/ticket';
type Props = {
  rows: Ticket[];
  activeTicketId?: string | undefined;
  selectedTicketId?: string | undefined;
  loading: boolean;
  filter: string;
  search: string;
  setFilter: (filter: string) => void;
  setSearch: (search: string) => void;
  onSelect: (id: string) => void;
  setViewTicket: (ticket: Ticket) => void;
};
export function TicketList({
  rows,
  activeTicketId,
  selectedTicketId,
  loading,
  filter,
  search,
  setFilter,
  setSearch,
  onSelect,
  setViewTicket,
}: Props) {
  const today = new Date();
  const visible = rows.filter(
    (t) =>
      (!filter || filter === t.status) &&
      t.title.toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <>
      <div className="line toolbar">
        <h2>
          티켓 <small>{rows.length}</small>
        </h2>
      </div>
      <div className="filters">
        <div className="tabs">
          {Object.entries({ '': '전체', ...statuses }).map(([value, label]) => (
            <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {label}
            </button>
          ))}
        </div>
        <input
          type="search"
          aria-label="티켓 검색"
          placeholder="티켓 제목 검색"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {loading ? (
        <p>불러오는 중…</p>
      ) : visible.length ? (
        visible.map((t) => (
          <div className="ticketRow" key={t.id} style={jiraTicketColor(t.jiraIssueKey)}>
            <button
              className="ticket"
              data-active-session={activeTicketId === t.id || undefined}
              aria-pressed={selectedTicketId === t.id}
              onClick={() => {
                onSelect(t.id);
              }}
            >
              <code className={t.jiraIssueKey ? 'jiraKey' : undefined}>
                {t.jiraIssueKey ?? '#' + t.number}
              </code>
              <div className="subject">{t.title}</div>
              <small title="우선순위" data-priority={t.jiraIssueKey ? 'jira' : t.priority}>
                {t.jiraIssueKey ? (t.jiraPriorityName ?? '미지정') : priorities[t.priority]}
              </small>
              <small>{t.dueAt ?? '기한 없음'}</small>
              <div className={'badge ' + t.status}>{statuses[t.status]}</div>
              <TicketDeadline ticket={t} today={today} />
            </button>
            <button
              className="ticketDetailsButton"
              title="티켓 상세 보기"
              aria-label={t.title + ' 보기'}
              onClick={() => setViewTicket(t)}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
              >
                <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </button>
          </div>
        ))
      ) : (
        <div className="blank">
          {rows.length
            ? '조건에 맞는 티켓이 없습니다.'
            : '아직 티켓이 없습니다. Jira 티켓을 가져와 배정하세요.'}
        </div>
      )}
    </>
  );
}
