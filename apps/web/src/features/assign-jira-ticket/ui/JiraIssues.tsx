import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { jiraTicketColor } from '@/entities/ticket';
import { useState } from 'react';
import { api } from '@/shared/api';
type Issue = { id: string; key: string; title: string; status: string; owner: string | null };
type Page = { space: string; issues: Issue[]; next: string };
export function JiraIssues({
  project,
  token,
  onImport,
}: {
  project: { id: string; name: string };
  token: string;
  onImport: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const client = useQueryClient();
  const issues = useInfiniteQuery({
    queryKey: ['jiraIssues'],
    enabled: expanded,
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      api<Page>('/jira/issues?' + new URLSearchParams({ page: pageParam }), token),
    getNextPageParam: (page) => page.next || undefined,
  });
  const assignment = useMutation({
    mutationFn: (issue: Issue) =>
      api('/projects/' + project.id + '/jira/issues/' + issue.id, token, 'POST'),
    onSuccess: () => {
      onImport();
      return client.invalidateQueries({ queryKey: ['jiraIssues'] });
    },
  });
  const pages = issues.data?.pages ?? [];
  const unassigned = [
    ...new Map(pages.flatMap((page) => page.issues).map((issue) => [issue.id, issue])).values(),
  ].filter((issue) => !issue.owner);
  const busy = issues.isFetching || assignment.isPending;
  const error = issues.error ?? assignment.error;
  return (
    <section className="jiraIssues" aria-label="Jira 티켓">
      <div className="jiraHeader">
        <h3>{expanded && pages[0] ? pages[0].space + ' 미배정 티켓' : 'Jira 티켓'}</h3>
        <div className="jiraControls">
          {expanded && (
            <button disabled={busy} onClick={() => void issues.refetch()}>
              새로고침
            </button>
          )}
          <button
            className={expanded ? undefined : 'primary'}
            aria-expanded={expanded}
            disabled={busy}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? 'Jira 티켓 접기' : 'Jira 티켓 가져오기'}
          </button>
        </div>
      </div>
      {busy && <small role="status">처리 중…</small>}
      {error && <p role="alert">{error.message}</p>}
      {expanded && (
        <>
          {!busy && !error && !unassigned.length && <p>이 페이지에 미배정 티켓이 없습니다.</p>}
          <ul>
            {unassigned.map((i) => (
              <li key={i.id} style={jiraTicketColor(i.key)}>
                <div className="jiraSummary">
                  <code className="jiraKey">{i.key}</code>
                  <strong>{i.title}</strong>
                </div>
                <div className="badge">{i.status}</div>
                <button disabled={busy} onClick={() => assignment.mutate(i)}>
                  {project.name}에 배정
                </button>
              </li>
            ))}
          </ul>
          {issues.hasNextPage && (
            <button disabled={busy} onClick={() => void issues.fetchNextPage()}>
              더 보기
            </button>
          )}
        </>
      )}
    </section>
  );
}
