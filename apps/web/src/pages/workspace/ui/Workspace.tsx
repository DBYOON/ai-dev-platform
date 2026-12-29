import { ApprovalSheet } from '@/widgets/approval-sheet';
import { ThemeToggle } from '@/shared/theme';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { sessionList } from '@/entities/session';
import { WorkspaceNavigation, useNavigation } from '../model/navigation';
import { TicketView } from '@/features/view-ticket';
import { jiraTicketColor } from '@/entities/ticket';
import { TicketList } from '@/widgets/ticket-list';
import { useJiraSync } from '@/features/sync-jira-tickets';
import { JiraIssues } from '@/features/assign-jira-ticket';
import { ProjectOverview } from '@/widgets/project-overview';
import { SessionManager } from '@/widgets/session-manager';
import { useState, type ReactNode } from 'react';
import { type Project, type Ticket } from '@ai/contracts';
import { Chat } from '@/widgets/session-chat';
import { Results } from '@/widgets/work-results';
import { sessionLabels, type AgentSession } from '@ai/contracts';
import { api } from '@/shared/api';
import './workspace.css';
import './desk.css';

import { errorText } from '@/shared/lib';
import { EditDialog, type Editor } from './EditDialog';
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

type WorkspaceProps = { token: string; health: ReactNode };
export function Workspace(props: WorkspaceProps) {
  return (
    <WorkspaceNavigation>
      <WorkspaceContent {...props} />
    </WorkspaceNavigation>
  );
}
function WorkspaceContent({ token, health }: WorkspaceProps) {
  const navigation = useNavigation();
  const { selected, ticketId, selectedSession, opened } = navigation;
  const client = useQueryClient();
  const [managing, setManaging] = useState(false);
  const [viewTicket, setViewTicket] = useState<Ticket | null>(null);
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const [actionError, setError] = useState('');
  const [editor, edit] = useState<Editor | null>(null);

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
  const unavailable = useJiraSync(
    token,
    id,
    tickets.some((t) => t.jiraIssueKey),
    setError,
  );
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
  const rows = tickets.filter((t) => t.projectId === id);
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
                <TicketList
                  rows={rows}
                  activeTicketId={activeTab?.ticketId}
                  selectedTicketId={currentTicket?.id}
                  loading={loading}
                  filter={filter}
                  search={search}
                  setFilter={setFilter}
                  setSearch={setSearch}
                  setViewTicket={setViewTicket}
                  onSelect={(ticketId) => {
                    navigation.selectTicket(ticketId, currentSession?.id);
                    setManaging(false);
                    showDiagnostic(false);
                  }}
                />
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
        sheetOpen={navigation.sheetOpen}
        setSheetOpen={navigation.setSheetOpen}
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
