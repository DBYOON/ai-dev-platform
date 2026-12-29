import { statuses, type Ticket, type JiraNode } from '@ai/contracts';
import { z } from 'zod';

const configSchema = z.object({
  JIRA_CLOUD_ID: z.uuid(),
  JIRA_PROJECT_KEY: z.string().regex(/^[A-Z][A-Z0-9]+$/),
  JIRA_EMAIL: z.email(),
  JIRA_API_TOKEN: z.string().trim().min(1),
});
const projectSchema = z.object({ key: z.string(), name: z.string() });

// Jira 호출은 고정한 Cloud 사이트로만 전송하고 필요한 응답 필드만 반환합니다.
async function requestJira<T>(
  env: NodeJS.ProcessEnv,
  request: typeof fetch,
  path: (key: string) => string,
  schema: z.ZodType<T>,
  operation?: { method: 'PUT' | 'POST' | 'DELETE'; body?: object },
) {
  const config = configSchema.safeParse(env);
  if (!config.success) return { error: 'JIRA_CONFIG' } as const;
  const { JIRA_CLOUD_ID, JIRA_PROJECT_KEY, JIRA_EMAIL, JIRA_API_TOKEN } = config.data;
  const url = new URL(
    '/ex/jira/' + JIRA_CLOUD_ID + '/rest/api/3/' + path(JIRA_PROJECT_KEY),
    'https://api.atlassian.com',
  );
  try {
    const response = await request(url, {
      headers: {
        Accept: 'application/json',
        ...(operation ? { 'Content-Type': 'application/json' } : {}),
        Authorization: 'Basic ' + Buffer.from(JIRA_EMAIL + ':' + JIRA_API_TOKEN).toString('base64'),
      },
      ...(operation ? { method: operation.method, body: JSON.stringify(operation.body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403)
        return { error: 'JIRA_ACCESS' } as const;
      if (response.status === 400) return { error: 'JIRA_FIELDS' } as const;
      if (response.status === 404) return { error: 'JIRA_PROJECT' } as const;
      return { error: 'JIRA_UNAVAILABLE' } as const;
    }
    const parsed = schema.safeParse(response.status === 204 ? null : await response.json());
    if (!parsed.success) return { error: 'JIRA_UNAVAILABLE' } as const;
    return {
      data: parsed.data,
      site: 'https://api.atlassian.com/ex/jira/' + JIRA_CLOUD_ID,
      space: JIRA_PROJECT_KEY,
    } as const;
  } catch {
    return { error: 'JIRA_UNAVAILABLE' } as const;
  }
}

export async function checkJira(env: NodeJS.ProcessEnv, request: typeof fetch = fetch) {
  const r = await requestJira(env, request, (key) => 'project/' + key, projectSchema);
  if (r.error) return { error: r.error };
  if (r.data.key !== r.space) return { error: 'JIRA_PROJECT' };
  return { project: r.data };
}
const issueSchema = z.object({
  id: z.string(),
  key: z.string(),
  fields: z.object({
    summary: z.string(),
    status: z.object({ name: z.string() }),
    project: z.object({ key: z.string() }),
  }),
});
const fields = 'summary,status,project';
// 시작일은 사이트마다 다른 사용자 정의 필드이며, 미반환 필드와 명시적인 날짜 해제를 구분합니다.
function jiraDateFields(env: NodeJS.ProcessEnv) {
  const start = env.JIRA_START_DATE_FIELD;
  return {
    start: start && /^customfield_[0-9]+$/.test(start) ? start : undefined,
    due: 'duedate',
  };
}
function datedIssue(env: NodeJS.ProcessEnv) {
  const { start, due } = jiraDateFields(env);
  const date = z.iso.date().nullable().optional();
  return issueSchema
    .extend({
      fields: issueSchema.shape.fields
        .extend({ priority: z.object({ name: z.string() }).nullish() })
        .and(z.object({ [due]: date, ...(start ? { [start]: date } : {}) })),
    })
    .transform((issue) => ({
      ...issue,
      startAt: start ? issue.fields[start] : undefined,
      dueAt: issue.fields[due],
    }));
}
function datedFields(env: NodeJS.ProcessEnv) {
  const { start, due } = jiraDateFields(env);
  return [...fields.split(','), 'priority', due, ...(start ? [start] : [])];
}
export function listJiraIssues(
  env: NodeJS.ProcessEnv,
  page: string,
  request: typeof fetch = fetch,
) {
  return requestJira(
    env,
    request,
    (key) => {
      const query = new URLSearchParams({
        jql: `project = "${key}" ORDER BY created DESC, key DESC`,
        fields,
        maxResults: '50',
      });
      if (page) query.set('nextPageToken', page);
      return 'search/jql?' + query;
    },
    z.object({ issues: z.array(issueSchema), nextPageToken: z.string().optional() }),
  );
}
export function getJiraIssue(env: NodeJS.ProcessEnv, id: string, request: typeof fetch = fetch) {
  return requestJira(
    env,
    request,
    () => 'issue/' + encodeURIComponent(id) + '?fields=' + datedFields(env).join(','),
    datedIssue(env),
  );
}

const jiraStatuses = new Map(
  Object.entries(statuses).map(([code, name]) => [String(name), code as Ticket['status']]),
);
export function localJiraStatus(name: string) {
  return jiraStatuses.get(name);
}

// Jira 설명(ADF)은 HTML로 실행하지 않고 문단과 목록을 유지한 텍스트로 표시합니다.
const nodeSchema: z.ZodType<JiraNode> = z.lazy(() =>
  z.object({
    type: z.string(),
    text: z.string().optional(),
    attrs: z.record(z.string(), z.unknown()).optional(),
    content: z.array(nodeSchema).optional(),
    marks: z
      .array(z.object({ type: z.string(), attrs: z.record(z.string(), z.unknown()).optional() }))
      .optional(),
  }),
);
export function descriptionText(node: JiraNode): string {
  const children = (node.content ?? []).map(descriptionText);
  if (node.type === 'text') {
    const href = node.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
    return typeof href === 'string' && href !== node.text
      ? (node.text ?? '') + ' (' + href + ')'
      : (node.text ?? '');
  }
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'bulletList' || node.type === 'orderedList') {
    let number = Number(node.attrs?.order ?? 1);
    return (node.content ?? [])
      .map((item) => {
        const parts = item.content ?? [];
        const marker = node.type === 'bulletList' ? '• ' : number + '. ';
        let marked = false;
        const line = parts
          .map((part) => {
            const value = descriptionText(part);
            if (part.type === 'bulletList' || part.type === 'orderedList')
              return value.replace(/^/gm, '  ');
            if (marked) return value;
            marked = true;
            return marker + value;
          })
          .join('\n');
        if (marked) number++;
        return line;
      })
      .join('\n');
  }
  if (node.type === 'tableRow') return children.join(' | ');
  if (children.length)
    return children.join(['paragraph', 'heading', 'codeBlock'].includes(node.type) ? '' : '\n');
  const label = node.attrs?.text ?? node.attrs?.shortName ?? node.attrs?.url ?? node.attrs?.alt;
  return typeof label === 'string' ? label : '';
}
export function getJiraDetail(env: NodeJS.ProcessEnv, id: string) {
  const schema = issueSchema.extend({
    fields: issueSchema.shape.fields
      .extend({
        description: z.union([nodeSchema, z.string(), z.null()]),
        priority: z.object({ name: z.string() }).nullish(),
        duedate: z.iso.date().nullish(),
      })
      .catchall(z.unknown()),
  });
  const start = jiraDateFields(env).start;
  return requestJira(
    env,
    fetch,
    () =>
      'issue/' +
      encodeURIComponent(id) +
      '?fields=' +
      [...datedFields(env), 'description'].join(','),
    schema.transform(({ id, key, fields }) => ({
      id,
      key,
      project: fields.project.key,
      title: fields.summary,
      status: fields.status.name,
      priority: fields.priority?.name ?? null,
      startAt: start && typeof fields[start] === 'string' ? String(fields[start]) : null,
      dueAt: fields.duedate ?? null,
      description: typeof fields.description === 'object' ? fields.description : null,
      content:
        typeof fields.description === 'string'
          ? fields.description
          : fields.description
            ? descriptionText(fields.description)
            : '',
    })),
  );
}

// 등록된 이슈 ID만 조회해 Jira 검색 인덱스의 지연이나 목록 페이지 순서에 의존하지 않습니다.
export function readLinkedIssues(
  env: NodeJS.ProcessEnv,
  ids: string[],
  request: typeof fetch = fetch,
) {
  return requestJira(
    env,
    request,
    () => 'issue/bulkfetch',
    z.object({ issues: z.array(datedIssue(env)) }),
    { method: 'POST', body: { issueIdsOrKeys: ids, fields: datedFields(env) } },
  );
}
