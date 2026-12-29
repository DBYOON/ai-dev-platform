import { SessionDuration } from '@/entities/session';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  chatErrors,
  type AgentSession,
  type Ticket,
  type ChatTurn,
  type ChatEvent,
} from '@ai/contracts';
import { api } from '@/shared/api';
import './chat.css';

const labels = {
  ACCEPTED: 'Codex 연결 중',
  RUNNING: '응답 생성 중',
  COMPLETED: '완료',
  FAILED: '실패',
  UNKNOWN: '결과 확인 필요',
  INTERRUPTED: '중단됨',
  INTERRUPTING: '중단 중',
};
const running = (t: ChatTurn) => ['ACCEPTED', 'RUNNING', 'INTERRUPTING'].includes(t.status);
type Props = {
  focusApproval: string | null;
  onApprovalFocus: () => void;
  token: string;
  session: AgentSession;
  ticket: Ticket;
  back: () => void;
};

export function Chat({ token, session, ticket, back, focusApproval, onApprovalFocus }: Props) {
  const [turns, update] = useState<ChatTurn[]>([]);
  const approvalCard = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focusApproval && approvalCard.current) {
      approvalCard.current.focus();
      approvalCard.current.scrollIntoView({ block: 'nearest' });
      onApprovalFocus();
    }
  }, [focusApproval, turns, onApprovalFocus]);
  const [connected, connect] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [documents, setDocuments] = useState<{ id: string; name: string }[]>([]);
  const [documentId, selectDocument] = useState('');
  useEffect(() => {
    let active = true;
    api<{ id: string; name: string }[]>('/projects/' + ticket.projectId + '/documents', token)
      .then((rows) => {
        if (active) setDocuments(rows);
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
    };
  }, [ticket.projectId, token]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [retry, reload] = useState(0);
  const pending = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const sticky = useRef(true);
  const closed = session.status !== 'ACTIVE';
  const blocked =
    closed || !connected || sending || turns.some((t) => running(t) || t.status === 'UNKNOWN');
  const path = '/sessions/' + session.id + '/turns';
  useEffect(() => {
    let active = true,
      socket: WebSocket,
      timer: number,
      attempt = 0;
    let sequence = 0;
    function open() {
      const url = new URL('/api/v1/ws', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(url);
      socket.onopen = () =>
        socket.send(
          JSON.stringify({
            type: 'session.subscribe',
            sessionId: session.id,
            lastSequence: sequence,
          }),
        );
      socket.onmessage = (event) => {
        if (!active) return;
        const data: ChatEvent = JSON.parse(event.data);
        if (data.sessionId !== session.id) return;
        if (data.type === 'session.replay') {
          // 동작 버튼은 바로 다음 스냅샷의 현재 승인 상태로만 활성화합니다.
          for (const event of data.events) {
            if (event.sequence === sequence + 1) sequence++;
          }
          return;
        }
        if (data.type === 'session.snapshot') {
          sequence = data.sequence;
          update(data.turns);
          connect(true);
          attempt = 0;
        } else if (data.type === 'turn.changed') {
          if (data.sequence <= sequence) return;
          if (data.sequence !== sequence + 1) {
            connect(false);
            socket.send(
              JSON.stringify({
                type: 'session.subscribe',
                sessionId: session.id,
                lastSequence: sequence,
              }),
            );
            return;
          }
          sequence = data.sequence;
          update((prev) =>
            prev.some((t) => t.id === data.turn.id)
              ? prev.map((t) => (t.id === data.turn.id ? data.turn : t))
              : [...prev, data.turn],
          );
        } else if (data.type === 'agent.message.delta') {
          update((prev) =>
            prev.map((t) =>
              t.id === data.turnId ? { ...t, answer: t.answer + data.payload.text } : t,
            ),
          );
        }
      };
      socket.onclose = (event) => {
        if (!active) return;
        connect(false);
        if (event.code === 4001) {
          window.dispatchEvent(new Event('auth-required'));
          return;
        }
        if (event.code === 1008 || attempt++ >= 5) {
          setError('실시간 연결을 확인하세요.');
          return;
        }
        timer = window.setTimeout(open, Math.min(5000, 500 * 2 ** attempt));
      };
    }
    connect(false);
    open();
    return () => {
      active = false;
      clearTimeout(timer);
      socket.close();
    };
  }, [session.id, retry]);
  useEffect(() => {
    const el = scroll.current;
    if (el && sticky.current) el.scrollTop = el.scrollHeight;
  }, [turns]);
  async function send(e: FormEvent) {
    e.preventDefault();
    if (blocked || !prompt.trim() || pending.current) return;
    pending.current = true;
    setSending(true);
    setError('');
    sticky.current = true;
    const key = crypto.randomUUID();
    try {
      await api(path, token, 'POST', {
        clientRequestId: key,
        prompt,
        ...(documentId ? { documentId } : {}),
      });
      setPrompt('');
      selectDocument('');
    } catch (e) {
      // POST 응답이 유실돼도 같은 작업을 다시 시작하지 않고 조회만 합니다.
      try {
        await api(path + '/by-request/' + key, token);
        setPrompt('');
        selectDocument('');
        reload((n) => n + 1);
      } catch {
        setError(e instanceof Error ? e.message : '전송 결과를 확인하세요.');
      }
    } finally {
      pending.current = false;
      setSending(false);
    }
  }
  async function control(route: string, body: object) {
    try {
      await api('/sessions/' + session.id + '/' + route, token, 'POST', body);
    } catch (e) {
      setError(e instanceof Error ? e.message : '상태를 다시 확인하세요.');
      reload((n) => n + 1);
    }
  }
  return (
    <div className="chat">
      <div className="line">
        <button onClick={back}>세션 관리</button>
        <strong>Codex 채팅</strong>
        <small className={connected ? 'online' : ''}>
          {connected ? '● 연결됨' : '○ 연결 대기'}
        </small>
      </div>
      <div className="topic">
        <code>#{ticket.number}</code> {ticket.title}
        <div>
          기준 {session.baseBranch} · 세션 {session.id.slice(0, 8)} ·{' '}
          {session.requirementVersion ? '요구사항 v' + session.requirementVersion : '요구사항 없음'}{' '}
          · <SessionDuration session={session} />
        </div>
      </div>
      <div
        className="transcript"
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget;
          sticky.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {!turns.length && connected && (
          <div className="welcome">
            <svg
              viewBox="0 0 48 48"
              fill="none"
              stroke="currentColor"
              strokeWidth="3"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M5 14 24 4 43 14 24 24Z M5 24 24 34 43 24 M5 34 24 44 43 34" />
            </svg>
            <h3>{closed ? '저장된 대화가 없습니다' : '무엇을 확인할까요?'}</h3>
            {!closed && (
              <>
                <p>작업 폴더의 코드와 요구사항을 읽고 분석합니다.</p>
                <button onClick={() => setPrompt('프로젝트 구조와 주요 실행 흐름을 설명해줘.')}>
                  프로젝트 구조 설명
                </button>
                <button
                  onClick={() => setPrompt('이 티켓의 요구사항을 검토하고 구현 순서를 제안해줘.')}
                >
                  구현 순서 제안
                </button>
              </>
            )}
          </div>
        )}
        {turns.map((t) => (
          <div key={t.id} className="exchange">
            <div className="question">{t.prompt}</div>
            <div className="speaker">
              Codex{' '}
              <small role="status">
                {labels[t.status]} · {new Date(t.createdAt).toLocaleTimeString('ko-KR')}
              </small>
            </div>
            <div className="answer">
              {t.answer || (!running(t) && !t.error ? '응답 본문이 없습니다.' : '')}
              {running(t) && <i aria-hidden="true" />}
            </div>
            {t.canInterrupt && t.status === 'RUNNING' && (
              <button disabled={!connected} onClick={() => control('interrupt', { turnId: t.id })}>
                작업 중단
              </button>
            )}
            {t.approval && (
              <section
                className="approval"
                tabIndex={-1}
                ref={t.approval.id === focusApproval ? approvalCard : undefined}
              >
                <h3>
                  {t.approval.kind === 'update' ? '기존 파일 수정 승인' : '새 파일 생성 승인'}
                </h3>
                <code>{t.approval.path}</code>
                <pre>
                  {t.approval.text.split('\n').map((line, i) => (
                    <div key={i} data-line={line[0]}>
                      {line || ' '}
                    </div>
                  ))}
                </pre>
                <small>만료 {new Date(t.approval.expiresAt).toLocaleTimeString('ko-KR')}</small>
                <div>
                  {(['accept', 'decline'] as const).map((choice) => (
                    <button
                      disabled={!connected}
                      key={choice}
                      onClick={() => control('approvals/' + t.approval!.id, { decision: choice })}
                    >
                      {choice === 'accept' ? '이번 파일만 승인' : '거부'}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {t.denied && (
              <small>
                {t.denialReason ??
                  '이 작업의 권한 요청이 거부되었습니다. 상세 사유가 기록되지 않았습니다.'}
              </small>
            )}
            {t.error && <p role="alert">{chatErrors[t.error] ?? '작업 상태를 확인하세요.'}</p>}
          </div>
        ))}
      </div>
      {error && (
        <div role="alert">
          {error}{' '}
          <button
            onClick={() => {
              setError('');
              reload((n) => n + 1);
            }}
          >
            다시 연결
          </button>
        </div>
      )}
      {closed ? (
        <small>종료된 세션의 대화 이력입니다.</small>
      ) : (
        <>
          {documents.length > 0 && (
            <label>
              이번 요청에 전달할 문서{' '}
              <select value={documentId} onChange={(e) => selectDocument(e.target.value)}>
                <option value="">첨부 안 함</option>
                {documents.map((doc) => (
                  <option key={doc.id} value={doc.id}>
                    {doc.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <form className="composer" onSubmit={send}>
            <textarea
              aria-label="메시지"
              value={prompt}
              maxLength={16000}
              rows={3}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder="메시지 입력 · Shift + Enter로 줄바꿈"
            />
            <button type="submit" className="primary" disabled={blocked || !prompt.trim()}>
              전송 ↑
            </button>
          </form>
          <small className="notice">
            파일 생성·수정은 개별 승인 · 전송 시 Codex 사용량이 차감될 수 있습니다. 메시지와 답변은
            로컬에 저장됩니다. 비밀키를 입력하지 마세요.
          </small>
        </>
      )}
    </div>
  );
}
