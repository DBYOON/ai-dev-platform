import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PendingApproval } from '@ai/contracts';
import { api } from './api';
import { useNavigation } from './workspaceState';

const queryKey = ['pendingApprovals'];
export function ApprovalSheet({
  token,
  onReview,
}: {
  token: string;
  onReview: (request: PendingApproval) => void;
}) {
  const client = useQueryClient();
  const { sheetOpen, setSheetOpen } = useNavigation();
  const toggle = useRef<HTMLButtonElement>(null);
  const query = useQuery({
    queryKey,
    queryFn: () => api<PendingApproval[]>('/approvals/pending', token),
    refetchInterval: 15000,
    refetchOnWindowFocus: true,
  });
  useEffect(() => {
    let stopped = false;
    let socket: WebSocket;
    let timer: number;
    let delay = 500;
    function connect() {
      const url = new URL('/api/v1/ws', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(url);
      socket.onopen = () => {
        if (stopped) return;
        delay = 500;
        socket.send(JSON.stringify({ type: 'approvals.subscribe' }));
      };
      socket.onmessage = async (event) => {
        if (stopped || JSON.parse(event.data).type !== 'approvals.changed') return;
        await client.cancelQueries({ queryKey });
        if (!stopped) void client.invalidateQueries({ queryKey });
      };
      socket.onclose = () => {
        if (stopped) return;
        timer = window.setTimeout(connect, delay);
        delay = Math.min(10000, delay * 2);
      };
    }
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      socket.close();
    };
  }, [client]);
  const rows = query.data ?? [];
  useEffect(() => {
    if (!rows.length) setSheetOpen(false);
  }, [rows.length, setSheetOpen]);
  if (!rows.length) return null;
  return (
    <aside
      className="approvalSheet"
      aria-label="세션 승인 대기"
      onKeyDown={(event) => {
        if (sheetOpen && event.key === 'Escape') {
          setSheetOpen(false);
          toggle.current?.focus();
        }
      }}
    >
      <button ref={toggle} aria-expanded={sheetOpen} onClick={() => setSheetOpen(!sheetOpen)}>
        <span aria-live="polite">승인 대기 {rows.length}건</span>{' '}
        <span aria-hidden="true">{sheetOpen ? '⌄' : '⌃'}</span>
      </button>
      {sheetOpen && (
        <ul>
          {rows.map((request) => (
            <li key={request.id}>
              <div>
                <small>
                  {request.projectName} · {request.ticketLabel} · 세션{' '}
                  {request.sessionId.slice(0, 8)}
                </small>
                <strong>{request.title}</strong>
                <code>{request.file}</code>
              </div>
              <button
                aria-label={request.ticketLabel + ' ' + request.file + ' 변경 검토'}
                onClick={() => onReview(request)}
              >
                검토
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
