import { ApprovalSheet } from './ApprovalSheet';
import { ThemeToggle } from './ThemeToggle';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { sessionList, useNavigation } from './workspaceState';
import { TicketView } from './TicketView';
import { jiraTicketColor } from './jiraTicketColor';
import { TicketDeadline } from './TicketDeadline';
import { JiraIssues } from './JiraIssues';
import { ProjectOverview } from './ProjectOverview';
import { SessionManager } from './SessionDialog';
import { useEffect, useState, useRef, type FormEvent, type ReactNode } from 'react';
import { statuses, priorities, type Project, type Ticket, type Requirement } from '@ai/contracts';
import { Chat } from './Chat';
import { Results } from './Results';
import { sessionLabels, type AgentSession } from '@ai/contracts';
import { api } from './api';
import './workspace.css';
import './desk.css';

type Editor = { kind: 'project'; item?: Project } | { kind: 'ticket'; item: Ticket };
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : '연결을 확인하세요.';
// 이름이 같은 프로젝트만 저장소의 끝 폴더부터 비교해 구별에 필요한 만큼 표시합니다.
function projectLabel(project: Project, projects: Project[]) {
  const peers = projects.filter((p) => p.id !== project.id && p.name === project.name);
  if (!peers.length) return project.name;
  const folders = project.repositoryPath.split('/').filter(Boolean);
  for (let depth = 1; depth <= folders.length; depth++) {
    const suffix = folders.slice(-depth).join('/');
    if (peers.every((p) => !p.repositoryPath.endsWith('/' + suffix))) {
      return project.name + ' · ' + suffix;
    }
  }
  return project.name + ' · ' + project.id;
}
function Folder() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 6Q2 4 4 4H10L13 7H20Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18Z" />
      <path d="M2 10H22" />
    </svg>
  );
}
function EmptyArt() {
  return (
    <svg className="art" aria-hidden="true" viewBox="0 0 240 144" fill="none">
      <defs>
        <linearGradient id="front" x2="0.3" y2="1">
          <stop stopColor="var(--action-hover)" />
          <stop offset="1" stopColor="var(--selected-line)" />
        </linearGradient>
      </defs>
      <g stroke="var(--control-line)">
        <ellipse cx="120" cy="93" rx="110" ry="32" strokeDasharray="3 5" />
        <ellipse cx="120" cy="100" rx="82" ry="24" />
      </g>
      <g stroke="var(--action)" strokeWidth="2">
        <path d="M39 40h10m-5-5v10m150 1h8m-4-4v8" />
        <circle cx="30" cy="103" r="2" />
        <circle cx="202" cy="111" r="2" />
      </g>
      <path
        d="M65 108 55 44Q54 36 62 36H99L113 49H163Q171 49 172 58L180 110Z"
        fill="var(--selected-hover)"
        stroke="var(--action)"
      />
      <g transform="rotate(9 128 53)">
        <rect x="94" y="18" width="64" height="78" rx="7" fill="var(--text)" />
        <path d="M105 32h35m-35 10h43m-43 10h24" stroke="var(--selected-line)" strokeWidth="4" />
      </g>
      <path
        d="M65 107 75 67Q76 61 84 61H177Q186 61 184 70L174 108Q173 115 165 115H73Q63 115 65 107"
        fill="url(#front)"
        stroke="var(--action-hover)"
      />
      <g stroke="var(--selected)" strokeWidth="3" transform="skewX(-12)">
        <path d="M132 81V96M132 91Q149 91 149 81" />
        <circle cx="132" cy="78" r="3" />
        <circle cx="132" cy="99" r="3" />
        <circle cx="149" cy="78" r="3" />
      </g>
    </svg>
  );
}

export function Workspace({ token, health }: { token: string; health: ReactNode }) {
  const navigation = useNavigation();
  const { selected, ticketId, selectedSession, opened } = navigation;
  const client = useQueryClient();
  const [managing, setManaging] = useState(false);
  const [viewTicket, setViewTicket] = useState<Ticket | null>(null);
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const [actionError, setError] = useState('');
  const [editor, edit] = useState<Editor | null>(null);

  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [jiraMessage, setJiraMessage] = useState('');
  const [checkingJira, setCheckingJira] = useState(false);
  async function checkJira() {
    setCheckingJira(true);
    setJiraMessage('');
    try {
      const result = await api<{ key: string; name: string }>('/jira/check', token, 'POST');
      setJiraMessage(result.key + ' · ' + result.name + ' 조회 성공');
    } catch (e) {
      setJiraMessage(errorText(e));
    } finally {
      setCheckingJira(false);
    }
  }
  const [diagnostic, showDiagnostic] = useState(false);
  const projectQuery = useQuery({
    queryKey: ['projects'],
    queryFn: () => api<Project[]>('/projects', token),
  });
  const projects = projectQuery.data ?? [];
  const project = projects.find((p) => p.id === selected) ?? projects[0];
  const id = project?.id;
  const ticketQuery = useQuery({
    queryKey: ['tickets', id],
    enabled: Boolean(id),
    queryFn: () => api<Ticket[]>('/projects/' + id + '/tickets', token),
  });
  const tickets = ticketQuery.data ?? [];
  const sessionsQuery = useQuery({
    ...sessionList(token),
    enabled: Boolean(id),
    refetchInterval: 15000,
  });
  const sessions = sessionsQuery.data ?? [];
  const loading = projectQuery.isLoading || ticketQuery.isLoading;
  const queryError = projectQuery.error ?? ticketQuery.error ?? sessionsQuery.error;
  const error = actionError || (queryError ? errorText(queryError) : '');
  const { mutateAsync: syncJira } = useMutation({
    mutationFn: (projectId: string) =>
      api<{ unavailable: string[]; skipped: string[] }>(
        '/projects/' + projectId + '/jira/sync',
        token,
        'POST',
      ),
  });
  const hasJira = tickets.some((t) => t.jiraIssueKey);
  useEffect(() => {
    setUnavailable([]);
    setError('');
    if (!id || !hasJira) return;
    const projectId = id;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function sync() {
      try {
        if (document.visibilityState === 'visible') {
          const result = await syncJira(projectId);
          if (active) {
            setUnavailable(result.unavailable);
            setError(
              result.skipped.length
                ? 'Jira 제목 또는 상태를 확인할 수 없는 티켓: ' + result.skipped.join(', ')
                : '',
            );
            await client.invalidateQueries({ queryKey: ['tickets', projectId] });
          }
        }
      } catch (e) {
        if (active) setError(errorText(e));
      } finally {
        if (active) timer = setTimeout(sync, 30000);
      }
    }
    void sync();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id, hasJira, client, syncJira]);
  function reload() {
    setError('');
    void client.invalidateQueries({ queryKey: ['projects'] });
    void client.invalidateQueries({ queryKey: ['tickets'] });
    void client.invalidateQueries({ queryKey: ['sessions'] });
  }
  function choose(next: string) {
    if (next !== id) {
      navigation.selectProject(next);
      setManaging(false);
    }
    setFilter('');
    setSearch('');
    setError('');
  }
  const today = new Date();
  const rows = tickets.filter((t) => t.projectId === id);
  const visible = rows.filter(
    (t) =>
      (!filter || filter === t.status) &&
      t.title.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const projectSessions = sessions.filter((s) => rows.some((t) => t.id === s.ticketId));
  const currentTicket =
    rows.find((t) => t.id === ticketId) ??
    rows.find((t) => projectSessions.some((s) => s.ticketId === t.id)) ??
    rows[0];
  const ticketSessions = projectSessions.filter((s) => s.ticketId === currentTicket?.id);
  const currentSession =
    selectedSession === ''
      ? undefined
      : (ticketSessions.find((s) => s.id === selectedSession) ?? ticketSessions[0]);
  // 중앙에 실제로 표시한 세션을 기준으로 티켓과 탭에 같은 강조색을 적용합니다.
  const activeTab = managing || diagnostic ? undefined : currentSession;
  const tabs = projectSessions.filter((s) => opened.includes(s.id) || s.id === currentSession?.id);
  function openSession(s: AgentSession) {
    client.setQueryData<AgentSession[]>(sessionList(token).queryKey, (list = []) =>
      list.some((row) => row.id === s.id) ? list : [s, ...list],
    );
    navigation.openSession(s, currentSession?.id);
    setManaging(false);
    showDiagnostic(false);
  }
  // 탭을 닫아도 서버 세션과 작업 폴더는 유지합니다.
  function closeTab(id: string) {
    navigation.closeTab(tabs, id, currentSession?.id);
    if (currentSession?.id === id) setManaging(tabs.length === 1);
  }
  const addProject = () => edit({ kind: 'project' });
  return (
    <>
      <div className="workspace desk">
        <nav>
          <div className="line">
            <h2>프로젝트</h2>
            <div className="projectControls">
              <ThemeToggle />
              <button className="plus" aria-label="프로젝트 추가" onClick={addProject}>
                ＋
              </button>
            </div>
          </div>
          <div className="panel">
            {error && (
              <div role="alert">
                {error} <button onClick={() => reload()}>다시 확인</button>
              </div>
            )}
            {!project ? (
              <div className="empty">
                {loading ? (
                  '불러오는 중…'
                ) : (
                  <>
                    <EmptyArt />
                    <h1>첫 프로젝트를 등록하세요</h1>
                    <p>로컬 Git 저장소를 연결해 티켓과 요구사항을 관리하세요.</p>
                    <button className="primary" onClick={addProject}>
                      ＋ 프로젝트 등록
                    </button>
                  </>
                )}
              </div>
            ) : (
              <>
                <div className="projectPicker">
                  <Folder />
                  <select
                    aria-label="프로젝트 선택"
                    value={project.id}
                    onChange={(event) => choose(event.target.value)}
                  >
                    {projects.map((item) => (
                      <option key={item.id} value={item.id}>
                        {projectLabel(item, projects)}
                      </option>
                    ))}
                  </select>
                </div>

                <JiraIssues
                  key={project.id}
                  project={project}
                  token={token}
                  onImport={() => reload()}
                />
                {tickets
                  .filter((t) => t.jiraIssueKey && unavailable.includes(t.jiraIssueKey))
                  .map((t) => (
                    <div key={t.id} className="jiraHeader">
                      <p>
                        {t.jiraIssueKey} · Jira 조회 불가 · {t.title}
                      </p>
                      <button
                        onClick={async () => {
                          if (
                            !window.confirm(
                              t.jiraIssueKey +
                                '을 Jira에서 삭제한 사실을 확인했나요? 확인하면 웹 목록에서 제거합니다.',
                            )
                          )
                            return;
                          try {
                            await api(
                              '/tickets/' +
                                t.id +
                                '?scope=local&confirmJira=' +
                                encodeURIComponent(t.jiraIssueKey!),
                              token,
                              'DELETE',
                            );
                            reload();
                          } catch (e) {
                            setError(errorText(e));
                          }
                        }}
                      >
                        삭제 확인 후 웹에서 제거
                      </button>
                    </div>
                  ))}
                <div className="line toolbar">
                  <h2>
                    티켓 <small>{rows.length}</small>
                  </h2>
                </div>
                <div className="filters">
                  <div className="tabs">
                    {Object.entries({ '': '전체', ...statuses }).map(([value, label]) => (
                      <button
                        key={value}
                        aria-pressed={filter === value}
                        onClick={() => setFilter(value)}
                      >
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
                        data-active-session={activeTab?.ticketId === t.id || undefined}
                        aria-pressed={currentTicket?.id === t.id}
                        onClick={() => {
                          navigation.selectTicket(t.id, currentSession?.id);
                          setManaging(false);
                          showDiagnostic(false);
                        }}
                      >
                        <code className={t.jiraIssueKey ? 'jiraKey' : undefined}>
                          {t.jiraIssueKey ?? '#' + t.number}
                        </code>
                        <div className="subject">{t.title}</div>
                        <small
                          title="우선순위"
                          data-priority={t.jiraIssueKey ? 'jira' : t.priority}
                        >
                          {t.jiraIssueKey
                            ? (t.jiraPriorityName ?? '미지정')
                            : priorities[t.priority]}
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
            )}
          </div>
          {currentTicket && (
            <div className="deskSessions">
              <div className="line">
                <h2>
                  작업 세션 <small>{ticketSessions.length}</small>
                </h2>
                <button
                  onClick={() => {
                    setManaging(true);
                    showDiagnostic(false);
                  }}
                >
                  세션 관리
                </button>
              </div>
              {ticketSessions.map((s) => (
                <button
                  key={s.id}
                  aria-pressed={activeTab?.id === s.id}
                  onClick={() => openSession(s)}
                >
                  <code>{s.id.slice(0, 8)}</code>
                  {sessionLabels[s.status]}
                </button>
              ))}
            </div>
          )}
          <div className="sidebarTools">
            <span className="sidebarProfile" role="img" aria-label="사용자 프로필" />
            <button
              type="button"
              popoverTarget="sidebar-tools-menu"
              aria-label="설정 메뉴"
              title="설정 메뉴"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinejoin="round"
              >
                <path d="m9.5 3-.6 2.2-1.4.8-2.2-.6-2.4 4.2 1.6 1.6v1.6l-1.6 1.6 2.4 4.2 2.2-.6 1.4.8.6 2.2h5l.6-2.2 1.4-.8 2.2.6 2.4-4.2-1.6-1.6v-1.6l1.6-1.6-2.4-4.2-2.2.6-1.4-.8-.6-2.2z" />
                <circle cx="12" cy="12" r="3" />
              </svg>
            </button>
            <div id="sidebar-tools-menu" popover="auto">
              <button
                type="button"
                disabled={!project}
                popoverTarget="sidebar-tools-menu"
                popoverTargetAction="hide"
                onClick={() => project && edit({ kind: 'project', item: project })}
              >
                프로젝트 설정
              </button>
              <button
                type="button"
                popoverTarget="sidebar-tools-menu"
                popoverTargetAction="hide"
                onClick={() => showDiagnostic(true)}
              >
                서버 연결 확인
              </button>
            </div>
          </div>
        </nav>
        <main className="deskCenter" aria-label="Codex 작업 공간">
          <div className="deskTabs" aria-label="열린 세션">
            {tabs.length ? (
              tabs.map((s) => {
                const ticket = rows.find((t) => t.id === s.ticketId)!;
                return (
                  <div className="deskTab" key={s.id} style={jiraTicketColor(ticket.jiraIssueKey)}>
                    <button aria-pressed={activeTab?.id === s.id} onClick={() => openSession(s)}>
                      <code className={ticket.jiraIssueKey ? 'jiraKey' : undefined}>
                        {ticket.jiraIssueKey ?? '#' + ticket.number}
                      </code>{' '}
                      {ticket.title} <code>{s.id.slice(0, 6)}</code>
                    </button>
                    <button
                      className="closeTab"
                      aria-label={s.id.slice(0, 6) + ' 탭 닫기'}
                      onClick={() => closeTab(s.id)}
                    >
                      ×
                    </button>
                  </div>
                );
              })
            ) : (
              <h2>Codex 작업 공간</h2>
            )}
          </div>
          {diagnostic ? (
            <div className="deskBody">
              <button onClick={() => showDiagnostic(false)}>← 업무 화면으로 돌아가기</button>
              {health}
              <section>
                <h2>Jira Cloud</h2>
                <button disabled={checkingJira} onClick={() => void checkJira()}>
                  {checkingJira ? '확인 중…' : 'Jira 연결 확인'}
                </button>
                <p role="status">{jiraMessage}</p>
              </section>
            </div>
          ) : !currentTicket ? (
            <div className="deskEmpty">
              <h2>Codex 작업 공간</h2>
              <p>프로젝트와 티켓을 선택하면 작업 세션을 열 수 있습니다.</p>
            </div>
          ) : managing || !currentSession ? (
            <SessionManager
              key={currentTicket.id}
              ticket={currentTicket}
              token={token}
              onOpen={openSession}
            />
          ) : !['ACTIVE', 'CLOSED'].includes(currentSession.status) ? (
            <div className="deskEmpty">
              <h2>{sessionLabels[currentSession.status]}</h2>
              <button onClick={() => setManaging(true)}>세션 관리</button>
            </div>
          ) : null}
          {tabs
            .filter((s) => ['ACTIVE', 'CLOSED'].includes(s.status))
            .map((s) => (
              <div
                key={s.id}
                className="deskChat"
                hidden={diagnostic || managing || s.id !== currentSession?.id}
              >
                <Chat
                  focusApproval={s.id === activeTab?.id ? navigation.focusedApproval : null}
                  onApprovalFocus={navigation.clearApprovalFocus}
                  session={s}
                  token={token}
                  ticket={rows.find((t) => t.id === s.ticketId)!}
                  back={() => setManaging(true)}
                />
              </div>
            ))}
        </main>
        <aside className="deskRight">
          <div className="deskOutput">
            {currentSession ? (
              <Results key={currentSession.id} session={currentSession} token={token} />
            ) : (
              <>
                <h2>작업 결과</h2>
                <p className="railEmpty">세션을 선택하면 캡처와 작업 결과가 표시됩니다.</p>
              </>
            )}
          </div>
          {project && (
            <ProjectOverview key={project.id} project={project.id} token={token} tickets={rows} />
          )}
        </aside>
      </div>
      <ApprovalSheet
        token={token}
        onReview={(request) => {
          navigation.reviewApproval(request, id, currentSession?.id);
          setManaging(false);
          showDiagnostic(false);
          setSearch('');
          setFilter('');
          reload();
        }}
      />
      {viewTicket && (
        <TicketView
          key={viewTicket.id}
          item={viewTicket}
          token={token}
          close={() => setViewTicket(null)}
          editLocal={() => {
            edit({ kind: 'ticket', item: viewTicket });
            setViewTicket(null);
          }}
        />
      )}
      {editor && (
        <EditDialog
          editor={editor}
          token={token}
          projectId={id ?? ''}
          close={() => edit(null)}
          done={(next) => {
            edit(null);
            choose(next);
            reload();
          }}
        />
      )}
    </>
  );
}

function EditDialog({
  editor,
  projectId,
  token,
  close,
  done,
}: {
  editor: Editor;
  projectId: string;
  token: string;
  close: () => void;
  done: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [history, setHistory] = useState<Requirement[]>([]);
  const [confirm, setConfirm] = useState(false);
  const project = editor.kind === 'project';
  const item = editor.item;
  const ticketId = !project ? item?.id : undefined;
  useEffect(() => {
    dialog.current?.showModal();
    if (ticketId)
      api<Requirement[]>('/tickets/' + ticketId + '/requirements', token)
        .then(setHistory)
        .catch((e) => setError(errorText(e)));
  }, [ticketId, token]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const values = Object.fromEntries(new FormData(event.currentTarget));
    try {
      const path = project ? '/projects' : '/tickets';
      const fields = project
        ? values
        : {
            ...values,
            startAt: values.startAt || null,
            dueAt: values.dueAt || null,
            revision: editor.item.revision,
          };
      const endpoint = path + (item ? '/' + item.id : '');
      if (!project && confirm) {
        await api(endpoint, token, 'DELETE');
        done(projectId);
        return;
      }
      const result = await api<{ id: string }>(endpoint, token, item ? 'PATCH' : 'POST', fields);
      done(project ? result.id : projectId);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  const title = project
    ? item
      ? '프로젝트 설정'
      : '프로젝트 등록'
    : item
      ? '티켓 수정'
      : '티켓 생성';
  return (
    <dialog
      ref={dialog}
      className="editor"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <form onSubmit={save} noValidate={confirm}>
        <div className="line">
          <h2>{confirm ? '티켓 삭제' : title}</h2>
          <button type="button" aria-label="닫기" disabled={busy} onClick={close}>
            ×
          </button>
        </div>
        {confirm && (
          <p>이 티켓을 목록에서 삭제할까요? 삭제한 티켓은 화면에서 복원할 수 없습니다.</p>
        )}
        <div hidden={confirm}>
          {project ? (
            <>
              <label>
                프로젝트 이름
                <input
                  name="name"
                  required
                  maxLength={100}
                  defaultValue={editor.item?.name}
                  placeholder="예) 쇼핑몰 웹"
                />
              </label>
              <label>
                Git 저장소 경로
                <input
                  name="repositoryPath"
                  required
                  defaultValue={editor.item?.repositoryPath}
                  placeholder="/Users/.../my-project"
                />
              </label>
              <small>Git 저장소 최상위 폴더의 절대 경로를 입력하세요.</small>
            </>
          ) : (
            <>
              <label>
                티켓 제목
                <input name="title" required maxLength={200} defaultValue={editor.item?.title} />
              </label>
              <div className="fields">
                <label>
                  상태
                  <select name="status" defaultValue={editor.item?.status ?? 'TODO'}>
                    {Object.entries(statuses).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  우선순위
                  <select name="priority" defaultValue={editor.item?.priority ?? 'NORMAL'}>
                    {Object.entries(priorities).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  시작일
                  <input type="date" name="startAt" defaultValue={editor.item?.startAt ?? ''} />
                </label>
                <label>
                  마감일
                  <input type="date" name="dueAt" defaultValue={editor.item?.dueAt ?? ''} />
                </label>
              </div>
              <label>
                요구사항
                <textarea
                  name="content"
                  rows={6}
                  maxLength={30000}
                  placeholder="텍스트 또는 Markdown으로 작성하세요."
                  defaultValue={editor.item?.content}
                />
              </label>
              {!!history.length && (
                <details>
                  <summary>요구사항 변경 이력 ({history.length})</summary>
                  {history.map((h) => (
                    <div key={h.version}>
                      <small>
                        v{h.version} · {new Date(h.createdAt).toLocaleString('ko-KR')}
                      </small>
                      <pre>{h.content || '(비움)'}</pre>
                    </div>
                  ))}
                </details>
              )}
            </>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="actions">
          {!project && item && !confirm && (
            <button
              className="danger"
              type="button"
              disabled={busy}
              onClick={() => {
                setError('');
                setConfirm(true);
              }}
            >
              티켓 삭제
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => (confirm ? setConfirm(false) : close())}
          >
            취소
          </button>
          <button className={confirm ? 'danger' : 'primary'} disabled={busy} type="submit">
            {busy ? '처리 중…' : confirm ? '확인' : item ? '저장' : project ? '등록' : '생성'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
