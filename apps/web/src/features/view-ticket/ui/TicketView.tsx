import { JiraDescription } from '@/entities/ticket';
import { useEffect, useRef, useState } from 'react';
import { priorities, statuses, type Ticket, type JiraNode } from '@ai/contracts';
import { api } from '@/shared/api';

type Detail = Pick<Ticket, 'title' | 'startAt' | 'dueAt' | 'content'> & {
  status: string;
  priority: string | null;
  description?: JiraNode | null;
};

export function TicketView({
  item,
  token,
  close,
  editLocal,
}: {
  item: Ticket;
  token: string;
  close: () => void;
  editLocal: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<Detail | null>(() =>
    item.jiraIssueKey
      ? null
      : { ...item, status: statuses[item.status], priority: priorities[item.priority] },
  );
  const [error, setError] = useState('');
  useEffect(() => {
    dialog.current?.showModal();
    if (!item.jiraIssueKey) return;
    let active = true;
    api<Detail>('/tickets/' + item.id + '/jira-detail', token)
      .then((value) => {
        if (active) setDetail(value);
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
    };
  }, [item.id, item.jiraIssueKey, token]);
  return (
    <dialog ref={dialog} className="editor ticketView" aria-label="티켓 보기" onCancel={close}>
      <div className="line">
        <h2>티켓 보기</h2>
        <button onClick={close} aria-label="닫기">
          ×
        </button>
      </div>
      <code>{item.jiraIssueKey ?? '#' + item.number}</code>
      {error ? (
        <p role="alert">{error}</p>
      ) : detail ? (
        <>
          <h3>{detail.title}</h3>
          <dl>
            {Object.entries({
              상태: detail.status,
              우선순위: detail.priority,
              시작일: detail.startAt,
              마감일: detail.dueAt,
            }).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value ?? '미지정'}</dd>
              </div>
            ))}
          </dl>
          <h3>요구사항</h3>
          {detail.description && detail.content.trim() ? (
            <div className="jiraDescription">
              <JiraDescription node={detail.description} />
            </div>
          ) : (
            <pre>
              {detail.content ||
                (item.jiraIssueKey
                  ? 'Jira에 등록된 설명이 없습니다.'
                  : '등록된 요구사항이 없습니다.')}
            </pre>
          )}
        </>
      ) : (
        <p role="status">Jira 티켓을 불러오는 중…</p>
      )}
      <div className="actions">
        {!item.jiraIssueKey && <button onClick={editLocal}>로컬 티켓 수정</button>}
        <button onClick={close}>닫기</button>
      </div>
    </dialog>
  );
}
